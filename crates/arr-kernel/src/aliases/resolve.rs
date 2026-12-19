#[cfg(test)]
use crate::test_support::AssertValue as _;

use std::{
    borrow::Cow,
    path::{Path, PathBuf},
    time::Duration,
};

use crate::{
    error::{AppError, ErrorCode, REMOTE_SESSION_RECOVERY},
    ipc::dto::{CommandPreview, Effort, NodeStatus, Role, RouteEntryView, VerifiedLevel},
    policy::{PlacementCheck, PlacementContext, PlacementTarget},
    runner::contract::{
        ArgTemplate, EnvPlan, ParserId, ProgramKind, PromptDelivery, ResolvedInvocation,
        RunProfile, RunnerKind,
    },
};

use super::{
    args::{preview_arg, readonly_args_are_safe, render_template, validate_text, EXEC_SLOTS},
    model::{
        effort_id, enum_id, role_id, Alias, AliasConfig, EffortConfig, EnvConfig, Executable, Node,
        Profile, Prompt, PromptMode, Runner, CODEX_EFFORT_ARGS, SANDBOX_PROFILE,
    },
};

pub(crate) use super::args::{canonical_prompt_in, render_sandbox_args};

use arr_types::{
    execution::{LaunchPlan, RuntimeSlot, ARGV_POINTER_MAX},
    template::{prompt_pointer, validate_prompt_argv},
};

pub use super::args::render_args;

struct Selection<'a> {
    role: Role,
    alias_id: &'a str,
    alias: &'a Alias,
    effort: Effort,
    proof: &'a EffortConfig,
    node_id: &'a str,
    node: &'a Node,
    executable: &'a Executable,
    runner: &'a Runner,
    kind: RunnerKind,
}

struct InvocationPlan<'a> {
    command: &'a str,
    args: Vec<ArgTemplate>,
    prompt: PromptDelivery,
    prompt_suffix: Option<String>,
    env: Cow<'a, EnvConfig>,
    timeout: Duration,
    parser: ParserId,
    remote: bool,
}

impl AliasConfig {
    pub(crate) fn remote_fallback_enabled(&self) -> bool {
        self.routing.fallback.auto && self.routing.fallback.policy == "same-provider-only"
    }

    pub fn remote_max_concurrent(&self, transport_id: &str, node_id: &str) -> u64 {
        self.nodes
            .get(node_id)
            .and_then(|node| node.max_concurrent)
            .or_else(|| {
                self.runners
                    .get(transport_id)
                    .and_then(|r| r.max_concurrent)
            })
            .unwrap_or(1)
    }

    /// Pick a live node without changing the role, alias, effort or executable.
    /// The caller must do this before a create can be sent.
    pub(crate) fn live_remote_node(
        &self,
        route: &RouteEntryView,
        node_pinned: bool,
        statuses: &[NodeStatus],
        placement: &PlacementContext,
    ) -> Result<String, AppError> {
        let has_error = |code| {
            statuses
                .iter()
                .filter_map(|node| node.detail.as_deref())
                .any(|detail| ErrorCode::from_wire(detail) == code)
        };
        if has_error(ErrorCode::RemoteAuthFailed) {
            return Err(AppError::new(
                ErrorCode::RemoteAuthFailed,
                REMOTE_SESSION_RECOVERY,
            ));
        }
        if has_error(ErrorCode::ConfirmationRequired) {
            return Err(arr_cnp::rpc::remote_redispatch_required(
                "请在远端节点检查并确认操作。",
            ));
        }
        if has_error(ErrorCode::RemoteUnavailable) {
            return Err(AppError::new(
                ErrorCode::RemoteUnavailable,
                "远端传输不可用。请启动服务并重新探测节点。",
            ));
        }
        let original = self.select(
            route.role,
            Some(&route.alias),
            Some(route.effort),
            Some(&route.node),
            PlacementCheck::Enforce(placement),
        )?;
        let available = |id: &str| {
            self.select(
                route.role,
                Some(&route.alias),
                Some(route.effort),
                Some(id),
                PlacementCheck::Enforce(placement),
            )
            .is_ok_and(|candidate| {
                candidate.kind == route.runner
                    && candidate.alias.provider == original.alias.provider
                    && candidate.alias.executable == original.alias.executable
            }) && statuses.iter().any(|node| {
                node.id == id
                    && node.runner == route.runner
                    && node.enabled
                    && node.online == Some(true)
                    && node.agents.contains(&original.alias.executable)
                    && node.providers.contains(&original.alias.provider)
            })
        };
        if available(&route.node) {
            return Ok(route.node.clone());
        }
        if !node_pinned && self.remote_fallback_enabled() {
            if let Some(sibling) = self.roles[role_id(route.role)]
                .nodes
                .iter()
                .find(|id| *id != &route.node && available(id))
            {
                return Ok(sibling.clone());
            }
        }
        Err(AppError::new(
            ErrorCode::NodeUnavailable,
            if node_pinned {
                format!(
                    "固定节点 {} 不可用。请恢复该节点，或更改固定节点后开启新编排。",
                    route.node
                )
            } else {
                format!(
                    "节点 {} 不可用，且没有同厂商、同执行器的备选节点。",
                    route.node
                )
            },
        ))
    }

    pub fn resolve(
        &self,
        role: Role,
        alias: Option<&str>,
        effort: Option<Effort>,
        node: Option<&str>,
    ) -> Result<ResolvedInvocation, AppError> {
        self.resolve_with_warnings(role, alias, effort, node)
            .map(|(invocation, warnings)| {
                for warning in warnings {
                    tracing::warn!(%warning, "Alias resolution warning");
                }
                invocation
            })
    }

    pub fn resolve_with_warnings(
        &self,
        role: Role,
        alias: Option<&str>,
        effort: Option<Effort>,
        node: Option<&str>,
    ) -> Result<(ResolvedInvocation, Vec<String>), AppError> {
        self.resolve_with_profile(role, alias, effort, node, RunProfile::ReadOnlyChat)
    }

    pub fn resolve_with_profile(
        &self,
        role: Role,
        alias: Option<&str>,
        effort: Option<Effort>,
        node: Option<&str>,
        profile: RunProfile,
    ) -> Result<(ResolvedInvocation, Vec<String>), AppError> {
        self.resolve_with_placement(
            role,
            alias,
            effort,
            node,
            profile,
            PlacementCheck::Enforce(&PlacementContext::default()),
        )
    }

    pub(crate) fn resolve_with_placement(
        &self,
        role: Role,
        alias: Option<&str>,
        effort: Option<Effort>,
        node: Option<&str>,
        profile: RunProfile,
        placement: PlacementCheck<'_>,
    ) -> Result<(ResolvedInvocation, Vec<String>), AppError> {
        self.resolve_profile(role, alias, effort, node, profile, placement, false)
    }

    pub(crate) fn resolve_probe(
        &self,
        role: Role,
        alias: &str,
        effort: Effort,
        node: &str,
    ) -> Result<ResolvedInvocation, AppError> {
        self.resolve_profile(
            role,
            Some(alias),
            Some(effort),
            Some(node),
            RunProfile::SandboxWrite,
            PlacementCheck::Plan,
            true,
        )
        .map(|(invocation, _)| invocation)
    }

    #[allow(clippy::too_many_arguments)]
    fn resolve_profile(
        &self,
        role: Role,
        alias: Option<&str>,
        effort: Option<Effort>,
        node: Option<&str>,
        profile: RunProfile,
        placement: PlacementCheck<'_>,
        probe_only: bool,
    ) -> Result<(ResolvedInvocation, Vec<String>), AppError> {
        self.check_profile_route(role, node, profile)?;
        let target = self.select(role, alias, effort, node, placement)?;
        let custom_write = profile == RunProfile::SandboxWrite
            && self
                .custom_driver_specs
                .get(&target.alias.executable)
                .is_some_and(|spec| spec.profiles.workspace_write.is_some());
        let settings = if custom_write {
            None
        } else {
            target.profile(profile)?
        };
        if profile == RunProfile::SandboxWrite && !probe_only {
            if self.exe_caps.is_none() && self.runtime_policy.is_none() {
                if settings.is_none_or(|profile| profile.verified != VerifiedLevel::Live) {
                    return Err(sandbox_forbidden(
                        "Sandbox writes have not been verified live",
                    ));
                }
            } else {
                let device = if target.kind == RunnerKind::Local {
                    "local"
                } else {
                    target.node_id
                };
                if !self
                    .caps(&target.alias.executable, device)
                    .is_some_and(|caps| caps.can_edit(device))
                {
                    return Err(sandbox_forbidden(
                        "Headless editing has not been verified on this device",
                    ));
                }
            }
        }
        if target.proof.verified == VerifiedLevel::Pending && !self.allow_pending && !probe_only {
            return Err(AppError::new(
                ErrorCode::ModelUnverified,
                "Model effort has not been verified",
            ));
        }
        let plan = self.plan(&target, settings, profile)?;
        let (program, program_kind) = plan.program(profile)?;
        let (env, mut warnings) = self.invocation_env(&target, &plan)?;
        if let Some(warning) = evidence_warning(target.proof.verified) {
            warnings.push(warning.into());
        }
        let invocation = ResolvedInvocation {
            role: target.role,
            provider: target.alias.provider.clone(),
            alias: target.alias_id.into(),
            effort: target.effort,
            cli_model: target.model().unwrap_or_default().into(),
            executable: target.alias.executable.clone(),
            runner: target.kind,
            node: target.node_id.into(),
            program,
            program_kind,
            args: plan.args,
            prompt_delivery: plan.prompt,
            prompt_suffix: plan.prompt_suffix,
            env,
            timeout: plan.timeout,
            parser: plan.parser,
            aliases_revision: self.revision.clone(),
        };
        Ok((invocation, warnings))
    }

    /// A preview describes a configured route, even before verification or CLI installation.
    /// It still enforces role, node, provider, and argument safety checks.
    pub fn preview(
        &self,
        role: Role,
        alias: Option<&str>,
        effort: Option<Effort>,
        node: Option<&str>,
    ) -> Result<CommandPreview, AppError> {
        self.preview_with_profile(role, alias, effort, node, RunProfile::ReadOnlyChat)
    }

    pub fn preview_with_profile(
        &self,
        role: Role,
        alias: Option<&str>,
        effort: Option<Effort>,
        node: Option<&str>,
        profile: RunProfile,
    ) -> Result<CommandPreview, AppError> {
        self.check_profile_route(role, node, profile)?;
        let target = self.select(
            role,
            alias,
            effort,
            node,
            PlacementCheck::Enforce(&PlacementContext::default()),
        )?;
        let settings = if profile == RunProfile::SandboxWrite
            && self
                .custom_driver_specs
                .get(&target.alias.executable)
                .is_some_and(|spec| spec.profiles.workspace_write.is_some())
        {
            None
        } else {
            target.profile(profile)?
        };
        let plan = self.plan(&target, settings, profile)?;
        let (env, mut warnings) = self.invocation_env(&target, &plan)?;
        if profile == RunProfile::SandboxWrite
            && settings.is_some_and(|settings| settings.verified != VerifiedLevel::Live)
        {
            warnings.push("Sandbox writes have not been verified live and cannot run yet".into());
        }
        if let Some(warning) = evidence_warning(target.proof.verified) {
            warnings.push(warning.into());
        }
        let resolved_path = if plan.remote {
            None
        } else {
            match plan.program(profile) {
                Ok((path, _)) => Some(path.to_string_lossy().into_owned()),
                Err(error)
                    if matches!(
                        error.code,
                        ErrorCode::ExecutableNotFound | ErrorCode::RemoteUnavailable
                    ) =>
                {
                    warnings.push(error.message);
                    None
                }
                Err(error) => return Err(error),
            }
        };
        let prompt_delivery = match plan.prompt {
            PromptDelivery::Stdin { .. } => "stdin",
            PromptDelivery::Arg { .. } => "pointer",
            PromptDelivery::FileRef => "file-ref",
        };
        Ok(CommandPreview {
            program: plan.command.to_owned(),
            resolved_path,
            args: plan.args.iter().map(preview_arg).collect(),
            prompt_delivery: prompt_delivery.into(),
            env_removed: env.remove,
            env_set_keys: env.set.into_keys().collect(),
            warnings,
        })
    }

    fn invocation_env(
        &self,
        target: &Selection<'_>,
        plan: &InvocationPlan<'_>,
    ) -> Result<(EnvPlan, Vec<String>), AppError> {
        let allow = if target.kind == RunnerKind::Local {
            self.policies.passthrough_for(&target.alias.executable)
        } else {
            &[]
        };
        env_plan_for_driver(&self.policies.env_strip, &plan.env, allow)
    }

    fn check_profile_route(
        &self,
        role: Role,
        node: Option<&str>,
        profile: RunProfile,
    ) -> Result<(), AppError> {
        if profile == RunProfile::SandboxWrite {
            let device = node.or_else(|| {
                self.roles
                    .get(role_id(role))
                    .map(|r| r.default.node.as_str())
            });
            if device.is_some_and(|id| {
                self.nodes.get(id).is_some_and(|n| n.runner != "local")
                    && !self.cnp_write_nodes.contains(id)
            }) {
                return Err(sandbox_forbidden(
                    "Sandbox writes require an authorized job transport",
                ));
            }
        }
        Ok(())
    }

    pub(crate) fn route_target<'a>(
        &'a self,
        route: &'a RouteEntryView,
    ) -> Option<PlacementTarget<'a>> {
        let alias = self.aliases.get(&route.alias)?;
        let proof = alias.efforts.get(effort_id(route.effort))?;
        Some(PlacementTarget::new(
            Some(&alias.provider),
            &alias.executable,
            proof.cli_model.as_deref().or(alias.cli_model.as_deref()),
            &route.node,
            route.runner == RunnerKind::Local,
        ))
    }

    fn select<'a>(
        &'a self,
        role: Role,
        alias: Option<&'a str>,
        effort: Option<Effort>,
        node: Option<&'a str>,
        placement: PlacementCheck<'_>,
    ) -> Result<Selection<'a>, AppError> {
        let config = self
            .roles
            .get(role_id(role))
            .ok_or_else(|| AppError::new(ErrorCode::RoleUnknown, "Role is not configured"))?;
        let alias_id = alias.unwrap_or(&config.default.alias);
        if !config.aliases.iter().any(|id| id == alias_id) {
            return Err(AppError::new(
                ErrorCode::AliasNotAllowedForRole,
                "Alias is not allowed for this role",
            ));
        }
        let alias = self
            .aliases
            .get(alias_id)
            .ok_or_else(|| AppError::new(ErrorCode::AliasNotFound, "Alias is not configured"))?;
        if !alias.enabled {
            return Err(AppError::new(ErrorCode::AliasDisabled, "Alias is disabled"));
        }
        if !config.providers.contains(&alias.provider) {
            return Err(cross_provider());
        }
        let effort = effort
            .or_else(|| enum_id(&config.default.effort))
            .ok_or_else(unsupported_effort)?;
        let effort_key = effort_id(effort);
        let proof = alias
            .efforts
            .get(effort_key)
            .filter(|_| config.efforts.iter().any(|name| name == effort_key))
            .ok_or_else(unsupported_effort)?;
        let custom = self.custom_driver_specs.contains_key(&alias.executable);
        let node_id = node
            .or_else(|| {
                custom
                    .then(|| {
                        config
                            .nodes
                            .iter()
                            .find(|id| {
                                self.nodes
                                    .get(*id)
                                    .is_some_and(|node| node.enabled && node.runner == "local")
                            })
                            .map(String::as_str)
                    })
                    .flatten()
            })
            .unwrap_or(&config.default.node);
        let node = self
            .nodes
            .get(node_id)
            .filter(|node| {
                node.enabled
                    && !RunnerKind::is_retired_id(&node.runner)
                    && node.providers.contains(&alias.provider)
                    && config.nodes.iter().any(|id| id == node_id)
            })
            .ok_or_else(node_unavailable)?;
        let kind = enum_id(&node.runner).ok_or_else(node_unavailable)?;
        let executable = self
            .executables
            .get(&alias.executable)
            .ok_or_else(executable_disabled)?;
        if !executable.supports_providers.contains(&alias.provider) {
            return Err(cross_provider());
        }
        if !executable.enabled {
            return Err(executable_disabled());
        }
        let runner = self
            .runners
            .get(&node.runner)
            .filter(|runner| runner.enabled)
            .ok_or_else(node_unavailable)?;
        if kind == RunnerKind::Local && !executable.local_enabled {
            return Err(executable_disabled());
        }
        if kind != RunnerKind::Local && !node.agents.contains(&alias.executable) {
            return Err(node_unavailable());
        }
        let target = Selection {
            role,
            alias_id,
            alias,
            effort,
            proof,
            node_id,
            node,
            executable,
            runner,
            kind,
        };
        if let Some(policy) = &self.runtime_policy {
            placement.check(
                policy,
                crate::policy::PlacementTarget::new(
                    Some(&alias.provider),
                    &alias.executable,
                    target.model(),
                    node_id,
                    target.kind == RunnerKind::Local,
                ),
            )?;
        }
        Ok(target)
    }

    fn plan<'a>(
        &'a self,
        target: &Selection<'a>,
        settings: Option<&Profile>,
        profile: RunProfile,
    ) -> Result<InvocationPlan<'a>, AppError> {
        if let Some(spec) = self.custom_driver_specs.get(&target.alias.executable) {
            let rendered = if profile == RunProfile::SandboxWrite {
                let mut writable = spec.clone();
                writable.profiles.readonly = spec
                    .profiles
                    .workspace_write
                    .clone()
                    .ok_or_else(|| sandbox_forbidden("Driver has no write profile"))?;
                writable.span_invocation(target.model(), effort_id(target.effort))?
            } else {
                spec.span_invocation(target.model(), effort_id(target.effort))?
            };
            return Ok(InvocationPlan {
                command: &spec.command,
                args: rendered.args,
                prompt: rendered.prompt,
                prompt_suffix: None,
                env: Cow::Owned(rendered.env),
                timeout: spec.timeout(),
                parser: spec.invoke.output_parser,
                remote: false,
            });
        }
        let cli_model = target.cli_model()?;
        let effort = target
            .proof
            .arg
            .as_deref()
            .unwrap_or_else(|| effort_id(target.effort));
        validate_text(effort)?;
        let executable = target.executable;
        match &target.kind {
            kind if *kind == RunnerKind::Local => {
                let command = executable
                    .command
                    .as_deref()
                    .ok_or_else(executable_disabled)?;
                let invoke = executable.invoke.as_ref().ok_or_else(executable_disabled)?;
                let get = |slot: &str| match slot {
                    "cliModel" => Some(cli_model),
                    "effort" => Some(effort),
                    _ => None,
                };
                let mut args = invoke
                    .base_args
                    .iter()
                    .chain(&invoke.effort_args)
                    .map(|arg| render_template(arg, EXEC_SLOTS, get))
                    .collect::<Result<Vec<_>, _>>()?;
                if profile == RunProfile::ReadOnlyChat {
                    let safe = |args: &[ArgTemplate]| {
                        readonly_args_are_safe(args.iter().filter_map(|arg| match arg {
                            ArgTemplate::Lit(text) => Some(text.as_str()),
                            _ => None,
                        }))
                    };
                    let (base, effort_args) = args.split_at(invoke.base_args.len());
                    let typed_effort =
                        invoke.effort_args == CODEX_EFFORT_ARGS && remote_id_ok(effort);
                    if !safe(base) || (!typed_effort && !safe(effort_args)) {
                        return Err(sandbox_forbidden("Unsafe read-only invocation arguments"));
                    }
                    if let Some(settings) = settings {
                        let extra = settings
                            .extra_args
                            .iter()
                            .map(|arg| render_template(arg, EXEC_SLOTS, get))
                            .collect::<Result<Vec<_>, _>>()?;
                        if !safe(&extra) {
                            return Err(sandbox_forbidden("Unsafe read-only profile arguments"));
                        }
                        args.extend(extra);
                    }
                } else if let Some(settings) = settings {
                    // Selection already checked the exact profile; do not interpolate it.
                    args.extend(settings.extra_args.iter().cloned().map(ArgTemplate::Lit));
                }
                if let Some(marker) = &invoke.prompt.arg_marker {
                    let marker = render_template(marker, EXEC_SLOTS, get)?;
                    if profile == RunProfile::ReadOnlyChat
                        && matches!(&marker, ArgTemplate::Lit(text) if !readonly_args_are_safe([text.as_str()]))
                    {
                        return Err(sandbox_forbidden("Unsafe read-only prompt marker"));
                    }
                    args.push(marker);
                }
                let prompt = prompt_delivery(&invoke.prompt);
                if prompt == PromptDelivery::FileRef {
                    args.push(ArgTemplate::Runtime(RuntimeSlot::PromptFile));
                }
                Ok(InvocationPlan {
                    command,
                    args,
                    prompt,
                    prompt_suffix: None,
                    env: Cow::Borrowed(&executable.env),
                    timeout: Duration::from_secs(
                        executable
                            .timeout_sec
                            .unwrap_or(self.limits.default_timeout_sec),
                    ),
                    parser: invoke.parser,
                    remote: false,
                })
            }
            _ => {
                let runner = target.runner;
                Ok(InvocationPlan {
                    command: target.node.runner.as_str(),
                    args: Vec::new(),
                    prompt: PromptDelivery::FileRef,
                    prompt_suffix: runner.prompt_suffix().map(str::to_owned),
                    env: Cow::Owned(EnvConfig {
                        inherit: false,
                        ..EnvConfig::default()
                    }),
                    timeout: Duration::from_secs(
                        runner
                            .timeout_sec
                            .unwrap_or(self.limits.default_timeout_sec),
                    ),
                    parser: ParserId::TransportEvents,
                    remote: true,
                })
            }
        }
    }
}

pub fn remote_id_ok(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && !id.starts_with('-')
        && id
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || b"._:-".contains(&ch))
}

impl Selection<'_> {
    fn profile(&self, profile: RunProfile) -> Result<Option<&Profile>, AppError> {
        let driver = self.alias.executable.as_str();
        if profile == RunProfile::ReadOnlyChat {
            let settings = self.executable.profiles.get("readonly-chat");
            // A caller can supply a typed AliasConfig without running V-21.
            if self.kind == RunnerKind::Local
                && driver == "claude"
                && (!arr_types::drivers::valid_model(self.cli_model()?)
                    || self
                        .proof
                        .arg
                        .as_deref()
                        .is_some_and(|arg| !remote_id_ok(arg))
                    || !self.executable.readonly_controls_are_safe(driver)
                    || settings.is_some_and(|p| !p.readonly_args_are_safe(driver)))
            {
                return Err(sandbox_forbidden("Unsafe read-only driver arguments"));
            }
            return Ok(settings);
        }
        // Keep a model or effort value from being interpreted as another CLI option.
        if !remote_id_ok(self.cli_model()?)
            || self
                .proof
                .arg
                .as_deref()
                .is_some_and(|arg| !remote_id_ok(arg))
        {
            return Err(sandbox_forbidden(
                "Sandbox model or effort is not a safe CLI value",
            ));
        }
        if self.kind != RunnerKind::Local {
            return if matches!(self.kind.as_str(), "lan" | "ssh")
                && AliasConfig::node_declares_write(driver)
            {
                Ok(None)
            } else {
                Err(sandbox_forbidden("Node has no write profile"))
            };
        }
        self.executable
            .profiles
            .get(SANDBOX_PROFILE)
            .filter(|_| self.executable.sandbox_template_is_safe(driver))
            .map(Some)
            .ok_or_else(|| sandbox_forbidden("No controlled sandbox profile is configured"))
    }

    fn cli_model(&self) -> Result<&str, AppError> {
        let model = self.model().ok_or_else(|| {
            AppError::new(ErrorCode::ConfigInvalid, "CLI model is not configured")
        })?;
        validate_text(model)?;
        Ok(model)
    }

    fn model(&self) -> Option<&str> {
        self.proof
            .cli_model
            .as_deref()
            .or(self.alias.cli_model.as_deref())
    }
}

impl InvocationPlan<'_> {
    fn program(&self, profile: RunProfile) -> Result<(PathBuf, ProgramKind), AppError> {
        if self.remote {
            return Ok((PathBuf::new(), ProgramKind::Other));
        }
        let program = resolve_program(self.command, ErrorCode::ExecutableNotFound);
        if !cfg!(windows)
            || profile != RunProfile::SandboxWrite
            || matches!(program, Ok((_, ProgramKind::Exe)))
        {
            return program;
        }
        // Prefer a native sibling; the runner can also authorize a pinned NodeScript.
        let native = |command: &str| {
            resolve_program(command, ErrorCode::ExecutableNotFound)
                .ok()
                .filter(|(_, kind)| *kind == ProgramKind::Exe)
        };
        if Path::new(self.command).extension().is_none() {
            let exe = format!("{}.exe", self.command);
            if let Some(program) = native(&exe) {
                return Ok(program);
            }
            let path = arr_types::catalog::WINDOWS_NATIVE_PATHS
                .iter()
                .find(|(name, _)| *name == exe)
                .and_then(|(_, key)| std::env::var(key).ok());
            if let Some(program) = path.as_deref().and_then(native) {
                return Ok(program);
            }
        }
        program
    }
}

fn resolve_program(
    command: &str,
    unresolved: ErrorCode,
) -> Result<(PathBuf, ProgramKind), AppError> {
    let (path, kind) = which_path(command)
        .ok_or_else(|| AppError::new(unresolved, "Configured command could not be resolved"))?;
    // which_program checked the absolute path. Shell restrictions apply only
    // after the registry has ruled out a pinned NodeScript.
    Ok((path, kind))
}

pub fn which_path(command: &str) -> Option<(PathBuf, ProgramKind)> {
    arr_kernel_api::exec::which_program(Path::new(command))
}

pub(crate) fn prompt_delivery(prompt: &Prompt) -> PromptDelivery {
    match prompt.mode {
        PromptMode::Stdin => PromptDelivery::Stdin {
            arg_marker: prompt.arg_marker.clone(),
        },
        // The packaged agy catalog predates AD-14. --print takes a bootstrap
        // directing the CLI to the span file, never the prompt itself.
        PromptMode::Arg
            if prompt.arg_marker.as_deref() == Some("--print") && prompt.max_bytes.is_none() =>
        {
            PromptDelivery::Pointer
        }
        PromptMode::Arg => PromptDelivery::Arg {
            max_bytes: prompt
                .max_bytes
                .unwrap_or(ARGV_POINTER_MAX)
                .min(ARGV_POINTER_MAX),
        },
        PromptMode::FileRef => PromptDelivery::FileRef,
        PromptMode::Pointer => PromptDelivery::Pointer,
    }
}

/// Select only once the launch route and the actual span path are known.
/// The declaration describes what this CLI accepts, not an argv body budget.
pub fn select_delivery(
    declaration: &PromptDelivery,
    launch: &LaunchPlan,
    file: &Path,
    file_slots: usize,
) -> Result<(PromptDelivery, Option<String>), AppError> {
    let batch = matches!(launch, LaunchPlan::BatchFallback);
    let delivery = match declaration {
        PromptDelivery::Stdin { .. } if !batch => declaration.clone(),
        PromptDelivery::FileRef if !batch => PromptDelivery::FileRef,
        _ => PromptDelivery::Pointer,
    };
    let operand = match delivery {
        PromptDelivery::Stdin { .. } => None,
        PromptDelivery::FileRef if file_slots != 0 => None,
        PromptDelivery::Pointer if *declaration == PromptDelivery::FileRef && file_slots != 0 => {
            None
        }
        _ => Some(prompt_pointer(
            file,
            *declaration == PromptDelivery::FileRef,
        )?),
    };
    validate_prompt_argv(
        launch,
        declaration,
        std::iter::repeat_n(file.to_str().unwrap_or_default(), file_slots)
            .chain(operand.as_deref()),
    )?;
    Ok((delivery, operand))
}

fn evidence_warning(level: VerifiedLevel) -> Option<&'static str> {
    match level {
        VerifiedLevel::Live => None,
        VerifiedLevel::Listed => Some("Model effort was listed but has not been tested live"),
        VerifiedLevel::Pending => Some("Model effort is pending verification and cannot run yet"),
    }
}

fn unsupported_effort() -> AppError {
    AppError::new(
        ErrorCode::EffortUnsupported,
        "Effort is not supported by the selected alias and role",
    )
}

fn sandbox_forbidden(message: &'static str) -> AppError {
    AppError::new(ErrorCode::ExecutionModeForbidden, message)
}

fn cross_provider() -> AppError {
    AppError::new(
        ErrorCode::CrossProviderForbidden,
        "Alias provider is not allowed",
    )
}

fn node_unavailable() -> AppError {
    AppError::new(
        ErrorCode::NodeUnavailable,
        "Node is disabled or does not support the selected target",
    )
}

fn executable_disabled() -> AppError {
    AppError::new(
        ErrorCode::ExecutableDisabled,
        "Executable is disabled or not configured for the selected node",
    )
}

#[cfg(test)]
use arr_types::environment::{build_env_plan, EnvStrip};
pub use arr_types::environment::{env_plan, env_plan_for_driver};
pub use arr_types::template::check_driver_command;

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn env_plan_strips_first_then_sets_and_can_start_empty() {
        let strip = EnvStrip {
            patterns: vec!["TEAM_*_TOKEN".into()],
            names: vec!["CUSTOM_SECRET".into()],
        };
        let mut config = EnvConfig {
            remove: vec!["https_proxy".into(), "HTTP_PROXY".into()],
            set: [("HTTPS_PROXY".into(), "synthetic-value-never-logged".into())].into(),
            warn_if_missing_any_of: vec!["https_proxy".into()],
            ..EnvConfig::default()
        };
        let inherited = || {
            [
                "Foo_Api_Key",
                "Anthropic_Auth_Token",
                "team_one_TOKEN",
                "custom_secret",
                "HTTP_proxy",
                "https_proxy",
                "NO_PROXY",
            ]
            .into_iter()
            .map(String::from)
        };
        let (plan, warnings) = build_env_plan(&strip, &config, inherited(), &[]).assert_value();
        assert!(plan.inherit);
        assert_eq!(
            plan.remove,
            [
                "Anthropic_Auth_Token",
                "Foo_Api_Key",
                "HTTP_proxy",
                "custom_secret",
                "https_proxy",
                "team_one_TOKEN",
            ]
        );
        assert_eq!(plan.set["HTTPS_PROXY"], "synthetic-value-never-logged");
        assert!(!format!("{plan:?}").contains("synthetic-value-never-logged"));
        assert!(warnings.is_empty());

        config.inherit = false;
        config.warn_if_missing_any_of = vec!["NO_PROXY".into()];
        let (empty, warnings) = build_env_plan(&strip, &config, inherited(), &[]).assert_value();
        assert!(!empty.inherit);
        assert!(empty.remove.is_empty());
        assert_eq!(empty.set, plan.set);
        assert_eq!(warnings.len(), 1);

        config
            .set
            .insert("foo_api_KEY".into(), "must-not-reinject".into());
        let error = build_env_plan(&strip, &config, inherited(), &[])
            .err()
            .assert_value();
        assert_eq!(error.code, ErrorCode::ConfigInvalid);
    }

    #[test]
    fn credential_passthrough_is_driver_specific_and_never_reinjects_overrides(
    ) -> Result<(), AppError> {
        let mut config: AliasConfig =
            serde_json::from_str(include_str!("../../../../config/model-aliases.json"))
                .map_err(|_| AppError::new(ErrorCode::ConfigInvalid, "Invalid fixture"))?;
        config.policies.passthrough_allowlist.insert(
            "codex".into(),
            vec!["FIXTURE_API_KEY".into(), "ANTHROPIC_AUTH_TOKEN".into()],
        );
        let env = EnvConfig {
            remove: vec!["Anthropic_Auth_Token".into()],
            ..EnvConfig::default()
        };
        let keys = || {
            [
                "Fixture_Api_Key",
                "Other_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "PATH",
            ]
            .map(String::from)
        };
        let plan = |driver| {
            build_env_plan(
                &config.policies.env_strip,
                &env,
                keys(),
                config.policies.passthrough_for(driver),
            )
        };
        assert_eq!(
            plan("codex")?.0.remove,
            ["ANTHROPIC_AUTH_TOKEN", "Other_API_KEY"]
        );
        assert_eq!(
            plan("claude")?.0.remove,
            ["ANTHROPIC_AUTH_TOKEN", "Fixture_Api_Key", "Other_API_KEY"]
        );
        assert!(plan("codex")?.0.set.is_empty());
        Ok(())
    }
}
