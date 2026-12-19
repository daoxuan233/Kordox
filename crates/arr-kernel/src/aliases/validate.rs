use std::{collections::BTreeSet, path::Path, sync::OnceLock};

use serde_json::Value;

use crate::{
    ipc::dto::{AliasIssue, Effort, IssueLevel, Role, VerifiedLevel},
    policy::{legacy, PolicyPresetId},
    runner::contract::{ProgramKind, RunnerKind},
};

use super::{
    args::{inspect, path_ok, readonly_args_are_safe, TemplateError, EXEC_SLOTS},
    model::{
        enum_id, AliasConfig, EffortDelivery, EnvConfig, EnvStrip, Executable, Node, Runner,
        SeatMode, CODEX_EFFORT_ARGS, ENV_STRIP_NAME, ENV_STRIP_PATTERN, SANDBOX_PROFILE,
    },
};

const SCHEMA: &str = include_str!("../../../../config/model-aliases.schema.json");

struct Issues(Vec<AliasIssue>);

impl Issues {
    fn error(&mut self, rule: &str, path: &str, message: &str) {
        self.0.push(issue(rule, IssueLevel::Error, path, message));
    }

    fn warn(&mut self, rule: &str, path: &str, message: &str) {
        self.0.push(issue(rule, IssueLevel::Warning, path, message));
    }
}

pub(super) fn issue(rule: &str, level: IssueLevel, path: &str, message: &str) -> AliasIssue {
    AliasIssue {
        rule: rule.into(),
        level,
        path: path.into(),
        message: message.into(),
    }
}

/// Returns a typed model only when no error-level issues remain.
pub fn load_config(bytes: &[u8]) -> Result<(AliasConfig, Vec<AliasIssue>), Vec<AliasIssue>> {
    load_config_with_legacy_preset(bytes).map(|(config, issues, _)| (config, issues))
}

pub(crate) fn load_config_with_legacy_preset(
    bytes: &[u8],
) -> Result<(AliasConfig, Vec<AliasIssue>, Option<PolicyPresetId>), Vec<AliasIssue>> {
    let mut issues = Issues(Vec::new());
    let Ok(raw) = serde_json::from_slice::<Value>(bytes) else {
        issues.error("CONFIG_INVALID", "", "Configuration is not valid JSON");
        return Err(issues.0);
    };
    let mut raw = crate::config_v3::resolve_overrides(raw).map_err(|error| {
        vec![issue(
            "CONFIG_INVALID",
            IssueLevel::Error,
            "",
            &error.message,
        )]
    })?;
    let legacy_preset = legacy::take_alias_preset(&mut raw).map_err(|_| {
        vec![issue(
            "CONFIG_INVALID",
            IssueLevel::Error,
            "/policies",
            "Invalid legacy policy",
        )]
    })?;
    if raw.get("schemaVersion").and_then(Value::as_str) != Some("2.0") {
        issues.error("V-01", "/schemaVersion", "Expected schemaVersion 2.0");
    }
    if raw.pointer("/policies/envStrip/patterns").is_none()
        || raw.pointer("/policies/envStrip/names").is_none()
    {
        issues.error(
            "V-18",
            "/policies/envStrip",
            "Built-in strip rules must be declared",
        );
    }

    // Alias is also constructed by runtime overlays, which have no user family override.
    let mut families = std::collections::BTreeMap::new();
    if let Some(aliases) = raw.get_mut("aliases").and_then(Value::as_object_mut) {
        for (id, alias) in aliases {
            if let Some(Value::String(account)) = alias.get_mut("account") {
                if account.chars().any(char::is_control)
                    || !(1..=64).contains(&account.trim().chars().count())
                {
                    issues.error(
                        "CONFIG_INVALID",
                        &format!("/aliases/{id}/account"),
                        "Account labels must contain 1 to 64 characters without control characters",
                    );
                } else {
                    *account = account.trim().to_owned();
                }
            }
            if let Some(family) = alias
                .as_object_mut()
                .and_then(|fields| fields.remove("modelFamily"))
            {
                if let Some(value) = family.as_str().filter(|s| {
                    !s.trim().is_empty() && s.len() <= 128 && !s.chars().any(char::is_control)
                }) {
                    families.insert(id.clone(), value.trim().to_owned());
                } else if !family.is_null() {
                    issues.error(
                        "CONFIG_INVALID",
                        &format!("/aliases/{id}/modelFamily"),
                        "Invalid model family",
                    );
                }
            }
        }
    }

    static SCHEMA_TREE: OnceLock<Option<Value>> = OnceLock::new();
    if let Some(schema) = SCHEMA_TREE.get_or_init(|| serde_json::from_str(SCHEMA).ok()) {
        inspect_fields(&mut raw, schema, schema, "", &mut issues);
    }
    let Ok(mut config) = serde_json::from_value::<AliasConfig>(raw) else {
        issues.error(
            "CONFIG_INVALID",
            "",
            "Configuration does not match the v2 field types",
        );
        return Err(issues.0);
    };
    config.model_families = families;
    validate(&mut config, &mut issues);
    if issues
        .0
        .iter()
        .any(|issue| issue.level == IssueLevel::Error)
    {
        Err(issues.0)
    } else {
        Ok((config, issues.0, legacy_preset))
    }
}

// The bundled schema is the field catalogue, including nested object and map entries.
fn inspect_fields(value: &mut Value, spec: &Value, root: &Value, path: &str, issues: &mut Issues) {
    let spec = spec
        .get("$ref")
        .and_then(Value::as_str)
        .and_then(|reference| reference.strip_prefix('#'))
        .and_then(|pointer| root.pointer(pointer))
        .unwrap_or(spec);
    if let Some(map) = value.as_object_mut() {
        if let Some(entry) = spec
            .get("additionalProperties")
            .filter(|entry| entry.is_object())
        {
            // In a typed map, a string notes entry is metadata unless strings are its values.
            if entry.get("type").and_then(Value::as_str) != Some("string")
                && map.get("notes").is_some_and(Value::is_string)
            {
                map.remove("notes");
            }
        }
        for (key, child) in map {
            // The v2 field catalogue predates the typed, deny-unknown context section.
            if path.is_empty() && key == "context" {
                continue;
            }
            let field_path = format!("{path}/{}", key.replace('~', "~0").replace('/', "~1"));
            if let Some(field) = spec
                .get("properties")
                .and_then(|fields| fields.get(key))
                .or_else(|| {
                    spec.get("additionalProperties")
                        .filter(|entry| entry.is_object())
                })
            {
                inspect_fields(child, field, root, &field_path, issues);
            } else if spec["additionalProperties"] == false {
                issues.error(
                    "CONFIG_INVALID",
                    &field_path,
                    "Unknown field is not allowed here",
                );
            } else if key != "notes" {
                issues.warn("V-15", &field_path, "Unknown field ignored");
            }
        }
    } else if let (Some(items), Some(values)) = (spec.get("items"), value.as_array_mut()) {
        for (index, child) in values.iter_mut().enumerate() {
            inspect_fields(child, items, root, &format!("{path}/{index}"), issues);
        }
    }
}

fn validate(config: &mut AliasConfig, issues: &mut Issues) {
    // Keep V-21 and explicit references tied to the source document. Defaults,
    // tier targets and resolution must all see the effective seats.
    let neutral = config.routing.seat_mode == SeatMode::Neutral;
    let declared_roles = neutral.then(|| config.roles.clone());
    config.expand_neutral_seats();
    let declared_roles = declared_roles.as_ref().unwrap_or(&config.roles);

    if !(1..=arr_types::drivers::McpInjection::MAX_RESPONSE_BYTES)
        .contains(&config.context.mcp.max_response_bytes)
    {
        issues.error(
            "V-12",
            "/context/mcp/maxResponseBytes",
            "MCP responses must be limited to 1..=65536 bytes",
        );
    }
    let strip = config.policies.env_strip.effective();
    let declared = &config.policies.env_strip;
    if !contains_case(&declared.patterns, ENV_STRIP_PATTERN)
        || !contains_case(&declared.names, ENV_STRIP_NAME)
    {
        issues.error(
            "V-18",
            "/policies/envStrip",
            "Built-in strip rules must be retained",
        );
    }
    let inline_max = crate::orchestrator::core::prompts::PROMPT_MAX_BYTES as u64;
    if !(1..=inline_max).contains(&config.limits.max_prompt_bytes)
        || config.limits.history_max_bytes > config.limits.max_prompt_bytes / 2
    {
        issues.error(
            "V-13",
            "/limits",
            "Inline prompt or history byte budget is out of range",
        );
    }
    check_bounds(
        Some(config.limits.default_timeout_sec),
        None,
        "/limits",
        issues,
    );
    if config.revision.trim().is_empty() {
        issues.error("CONFIG_INVALID", "/revision", "Revision must not be empty");
    }
    let mut efforts = BTreeSet::new();
    for effort in &config.efforts {
        if enum_id::<Effort>(effort).is_none() || !efforts.insert(effort.as_str()) {
            issues.error("V-02", "/efforts", "Unknown or duplicate effort");
        }
    }

    for id in config.providers.keys() {
        check_id(id, &format!("/providers/{id}"), issues);
    }
    for (id, executable) in &config.executables {
        let path = format!("/executables/{id}");
        check_id(id, &path, issues);
        check_executable(id, executable, &strip, &path, issues);
        if let Some(args) = &executable.resume_args {
            if let Err(error) = arr_types::drivers::validate_resume_args(args) {
                issues.error("V-12", &format!("{path}/resumeArgs"), &error.message);
            }
        }
        if let Some(state) = &executable.state {
            if let Err(error) = state.validate() {
                issues.error("V-12", &format!("{path}/state"), &error.message);
            }
        }
        if executable.profiles.contains_key(SANDBOX_PROFILE) {
            let reachable = declared_roles.values().any(|role| {
                role.aliases.iter().any(|alias| {
                    config.aliases.get(alias).is_some_and(|alias| {
                        alias.executable == *id
                            && role.nodes.iter().any(|node| {
                                config.nodes.get(node).is_some_and(|node| {
                                    node.runner == "local"
                                        && node.providers.contains(&alias.provider)
                                })
                            })
                    })
                })
            });
            if !reachable || !executable.sandbox_template_is_safe(id) {
                issues.error(
                    "V-21",
                    &format!("{path}/profiles/{SANDBOX_PROFILE}"),
                    "Sandbox writes require an eligible seat and the bundled driver template",
                );
            }
        }
    }
    for (id, runner) in &config.runners {
        let path = format!("/runners/{id}");
        check_id(id, &path, issues);
        if RunnerKind::is_retired_id(id) {
            issues.error("V-17", &path, "Retired transport is not an active runner");
        }
        check_runner(runner, id == "local", &strip, &path, issues);
    }
    for (id, alias) in &config.aliases {
        let path = format!("/aliases/{id}");
        check_id(id, &path, issues);
        check_id(&alias.provider, &format!("{path}/provider"), issues);
        check_optional_arg(alias.cli_model.as_deref(), &path, issues);
        let executable = config.executables.get(&alias.executable);
        if !config.providers.contains_key(&alias.provider)
            || !executable.is_some_and(|exe| exe.supports_providers.contains(&alias.provider))
        {
            issues.error(
                "V-03",
                &path,
                "Alias provider or executable is missing or incompatible",
            );
        }
        for (name, effort) in &alias.efforts {
            let path = format!("{path}/efforts/{name}");
            check_effort(&efforts, name, &path, issues);
            check_optional_arg(effort.cli_model.as_deref(), &path, issues);
            check_optional_arg(effort.arg.as_deref(), &path, issues);
            if !alias.enabled {
                continue;
            }
            let local_invoke = executable
                .filter(|exe| exe.local_enabled)
                .and_then(|exe| exe.invoke.as_ref());
            if (local_invoke
                .is_some_and(|invoke| invoke.effort_delivery == EffortDelivery::ModelSuffix)
                && effort.cli_model.is_none())
                || (local_invoke.is_some()
                    || config.nodes.values().any(|node| {
                        node.runner != "local" && node.agents.contains(&alias.executable)
                    }))
                    && effort
                        .cli_model
                        .as_ref()
                        .or(alias.cli_model.as_ref())
                        .is_none()
            {
                issues.error("V-04", &path, "Enabled effort requires a CLI model");
            }
        }
    }
    for (id, node) in &config.nodes {
        check_node(config, id, node, issues);
        check_bounds(None, node.max_concurrent, &format!("/nodes/{id}"), issues);
    }
    for (id, role) in &config.roles {
        let declared = &declared_roles[id];
        let path = format!("/roles/{id}");
        check_id(id, &path, issues);
        check_provider_ids(&declared.providers, &format!("{path}/providers"), issues);
        if enum_id::<Role>(id).is_none() {
            issues.error("V-08", &path, "Role is not supported by the IPC contract");
        }
        for effort in &declared.efforts {
            check_effort(&efforts, effort, &format!("{path}/efforts"), issues);
        }
        check_effort(
            &efforts,
            &role.default.effort,
            &format!("{path}/default/effort"),
            issues,
        );
        for id in &declared.aliases {
            match config.aliases.get(id) {
                Some(alias) if alias.enabled => {
                    if !neutral && !role.providers.contains(&alias.provider) {
                        issues.error(
                            "V-07",
                            &format!("{path}/aliases"),
                            "Enabled alias is outside the role's providers",
                        );
                    }
                }
                None => issues.error(
                    "V-07",
                    &format!("{path}/aliases"),
                    "Role references an unknown alias",
                ),
                _ => {}
            }
        }
        for id in &declared.nodes {
            if let Some(node) = config.nodes.get(id) {
                if neutral {
                    if node.enabled && !config.serves_any_alias(node) {
                        issues.error(
                            "V-09",
                            &format!("{path}/nodes"),
                            "Node cannot serve any enabled alias",
                        );
                    }
                } else if !role
                    .providers
                    .iter()
                    .all(|provider| node.providers.contains(provider))
                {
                    issues.error(
                        "V-09",
                        &format!("{path}/nodes"),
                        "Node does not cover the role's providers",
                    );
                }
                // Other seats must not mask a disabled local default (V-19).
                let local_aliases = if neutral && id == &role.default.node {
                    std::slice::from_ref(&role.default.alias)
                } else {
                    &role.aliases
                };
                if node.runner == "local"
                    && !local_aliases.iter().any(|id| {
                        config.aliases.get(id).is_some_and(|alias| {
                            alias.enabled
                                && node.providers.contains(&alias.provider)
                                && config
                                    .executables
                                    .get(&alias.executable)
                                    .is_some_and(|exe| exe.enabled && exe.local_enabled)
                        })
                    })
                {
                    issues.error(
                        "V-19",
                        &format!("{path}/nodes"),
                        "Local node has no enabled executable for this role",
                    );
                }
            } else {
                issues.error(
                    "V-09",
                    &format!("{path}/nodes"),
                    "Role references an unknown node",
                );
            }
        }
        let default = &role.default;
        let alias = config.aliases.get(&default.alias);
        let node = config.nodes.get(&default.node);
        let unassigned = declared.nodes.is_empty() && default.node.is_empty();
        let path = format!("{path}/default");
        if !role.aliases.contains(&default.alias)
            || !role.efforts.contains(&default.effort)
            || (!neutral && !unassigned && !role.nodes.contains(&default.node))
            || !alias.is_some_and(|alias| {
                alias.enabled
                    && role.providers.contains(&alias.provider)
                    && alias.efforts.contains_key(&default.effort)
                    && (unassigned
                        || node.is_some_and(|node| {
                            node.providers.contains(&alias.provider)
                                && config
                                    .executables
                                    .get(&alias.executable)
                                    .is_some_and(|exe| {
                                        exe.enabled
                                            && if node.runner == "local" {
                                                exe.local_enabled
                                            } else {
                                                node.agents.contains(&alias.executable)
                                            }
                                    })
                        }))
            })
        {
            issues.error(
                "V-08",
                &path,
                "Default alias, effort, and node are incompatible",
            );
        } else if unassigned {
            issues.warn("V-08", &path, "No node is assigned; role is unavailable");
        } else if node.is_some_and(|node| !node.enabled) {
            issues.warn(
                "V-08",
                &path,
                "Default node is disabled; role is unavailable",
            );
        } else if node
            .and_then(|node| config.runners.get(&node.runner))
            .is_some_and(|runner| !runner.enabled)
        {
            issues.warn(
                "V-08",
                &path,
                "Default runner is disabled; role is unavailable",
            );
        }
    }
    for (tier, selections) in &config.routing.tiers {
        for (role, selection) in selections {
            let path = format!("/routing/tiers/{tier}/{role}");
            check_effort(&efforts, &selection.effort, &path, issues);
            if !config.routing_target_live(role, selection) {
                issues.warn("V-10", &path, "Tier target is not live-verified and usable");
            }
        }
    }
    if config.routing.fallback.policy != "same-provider-only" {
        issues.error(
            "V-11",
            "/routing/fallback/policy",
            "Cross-provider fallback is forbidden",
        );
    }
}

fn check_node(config: &AliasConfig, id: &str, node: &Node, issues: &mut Issues) {
    let path = format!("/nodes/{id}");
    check_id(id, &path, issues);
    check_provider_ids(&node.providers, &format!("{path}/providers"), issues);
    let kind = enum_id(&node.runner);
    if !config.runners.contains_key(&node.runner) || kind.is_none() {
        issues.error("V-17", &path, "Node references an unknown runner");
    }
    if kind != Some(RunnerKind::Local)
        && !node
            .agents
            .iter()
            .all(|id| config.executables.contains_key(id))
    {
        issues.error(
            "V-17",
            &path,
            "Remote node agents must reference known executables",
        );
    }
}

fn check_executable(
    driver: &str,
    exe: &Executable,
    strip: &EnvStrip,
    path: &str,
    issues: &mut Issues,
) {
    check_provider_ids(
        &exe.supports_providers,
        &format!("{path}/supportsProviders"),
        issues,
    );
    check_command(exe.command.as_deref(), exe.enabled, path, issues);
    check_bounds(exe.timeout_sec, exe.max_concurrent, path, issues);
    check_env(&exe.env, strip, path, issues);
    if exe.enabled && exe.local_enabled && exe.invoke.is_none() {
        issues.error(
            "V-19",
            path,
            "Enabled local executable requires an invocation template",
        );
    }
    if let Some(invoke) = &exe.invoke {
        let effort_safe = driver != "codex"
            || invoke.effort_args == CODEX_EFFORT_ARGS
            || readonly_args_are_safe(invoke.effort_args.iter().map(String::as_str));
        if !exe.readonly_controls_are_safe(driver) || !effort_safe {
            issues.error(
                "V-21",
                &format!("{path}/invoke"),
                "Unsafe read-only invocation arguments",
            );
        }
        check_templates(
            &invoke.base_args,
            EXEC_SLOTS,
            &format!("{path}/invoke/baseArgs"),
            issues,
        );
        let slots = check_templates(
            &invoke.effort_args,
            EXEC_SLOTS,
            &format!("{path}/invoke/effortArgs"),
            issues,
        );
        if invoke.effort_delivery == EffortDelivery::Args && !slots.contains("effort") {
            issues.error("V-04", path, "effortArgs must include {effort}");
        }
        check_single_template(
            invoke.prompt.arg_marker.as_deref(),
            EXEC_SLOTS,
            &format!("{path}/invoke/prompt/argMarker"),
            issues,
        );
    }
    if let Some(probe) = &exe.probe {
        check_templates(
            &probe.version_args,
            &[],
            &format!("{path}/probe/versionArgs"),
            issues,
        );
        if let Some(args) = &probe.list_models_args {
            check_templates(args, &[], &format!("{path}/probe/listModelsArgs"), issues);
        }
    }
    for (id, profile) in &exe.profiles {
        if id == SANDBOX_PROFILE {
            // V-21 binds the complete write template above, before platform filtering.
            continue;
        }
        if !profile.readonly_args_are_safe(driver) {
            issues.error(
                "V-21",
                &format!("{path}/profiles/{id}/extraArgs"),
                "Unsafe read-only profile arguments",
            );
        }
        check_templates(
            &profile.extra_args,
            EXEC_SLOTS,
            &format!("{path}/profiles/{id}/extraArgs"),
            issues,
        );
    }
}

fn check_runner(runner: &Runner, local: bool, strip: &EnvStrip, path: &str, issues: &mut Issues) {
    if local && runner.command.is_some() {
        issues.error("V-12", path, "Local runner does not accept a command");
    }
    check_bounds(runner.timeout_sec, runner.max_concurrent, path, issues);
    check_env(&runner.env, strip, path, issues);
}

fn check_single_template(arg: Option<&str>, allowed: &[&str], path: &str, issues: &mut Issues) {
    if let Some(arg) = arg {
        check_template(arg, allowed, path, issues);
    }
}

fn check_templates(
    args: &[String],
    allowed: &[&str],
    path: &str,
    issues: &mut Issues,
) -> BTreeSet<String> {
    args.iter()
        .enumerate()
        .flat_map(|(i, arg)| check_template(arg, allowed, &format!("{path}/{i}"), issues))
        .collect()
}

fn check_template(arg: &str, allowed: &[&str], path: &str, issues: &mut Issues) -> Vec<String> {
    match inspect(arg, allowed) {
        Ok(slots) => slots,
        Err(error) => {
            let (rule, message) = match error {
                TemplateError::Placeholder => ("V-05", "Invalid or disallowed placeholder"),
                TemplateError::Literal => ("V-06", "Argument contains disallowed characters"),
                TemplateError::Confirm => ("V-20", "Confirmation flags are forbidden in templates"),
            };
            issues.error(rule, path, message);
            Vec::new()
        }
    }
}

fn check_optional_arg(arg: Option<&str>, path: &str, issues: &mut Issues) {
    if let Some(arg) = arg {
        check_template(arg, &[], path, issues);
    }
}

pub(super) fn command_is_path(command: &str) -> bool {
    command.contains(['/', '\\', ':'])
}

fn check_command(command: Option<&str>, required: bool, path: &str, issues: &mut Issues) {
    let path = format!("{path}/command");
    match command {
        None | Some("") if required => {
            issues.error("V-12", &path, "Enabled command must not be empty")
        }
        Some(command) if command.trim().is_empty() && required => {
            issues.error("V-12", &path, "Enabled command must not be blank");
        }
        Some(command) if command_is_path(command) && !command_path_ok(Path::new(command)) => {
            issues.error("V-16", &path, "Invalid absolute command path");
        }
        Some(command) if !command_is_path(command) && !command.is_empty() => {
            check_optional_arg(Some(command), &path, issues);
        }
        _ => {}
    }
}

fn command_path_ok(path: &Path) -> bool {
    if cfg!(windows) && arr_kernel_api::exec::program_kind(path) == ProgramKind::Exe {
        arr_kernel_api::exec::launch_path_ok(path, ProgramKind::Exe)
    } else {
        path_ok(path)
    }
}

fn check_bounds(timeout: Option<u64>, concurrent: Option<u64>, path: &str, issues: &mut Issues) {
    if timeout.is_some_and(|value| !(30..=7200).contains(&value)) {
        issues.error("V-12", path, "Timeout must be in [30, 7200] seconds");
    }
    if concurrent.is_some_and(|value| !(1..=8).contains(&value)) {
        issues.error("V-12", path, "Concurrency must be in [1, 8]");
    }
}

fn check_env(env: &EnvConfig, strip: &EnvStrip, path: &str, issues: &mut Issues) {
    let mut keys = BTreeSet::new();
    for (key, value) in &env.set {
        if strip.matches(key)
            || !env_key_ok(key)
            || !keys.insert(key.to_ascii_uppercase())
            || value.contains('\0')
        {
            issues.error(
                "V-18",
                &format!("{path}/env/set"),
                "Environment override has a stripped, invalid, or duplicate key",
            );
        }
    }
}

fn check_effort(efforts: &BTreeSet<&str>, effort: &str, path: &str, issues: &mut Issues) {
    if !efforts.contains(effort) {
        issues.error(
            "V-02",
            path,
            "Effort is not declared in the global effort list",
        );
    }
}

fn check_provider_ids(providers: &[String], path: &str, issues: &mut Issues) {
    for (index, provider) in providers.iter().enumerate() {
        check_id(provider, &format!("{path}/{index}"), issues);
    }
}

fn check_id(id: &str, path: &str, issues: &mut Issues) {
    if !(2..=32).contains(&id.len())
        || !id.as_bytes()[0].is_ascii_lowercase()
        || !id
            .bytes()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == b'-')
    {
        issues.error(
            "V-14",
            path,
            "ID must be lowercase kebab case (2 to 32 characters)",
        );
    }
}

impl AliasConfig {
    pub fn routing_target_live(&self, role_id: &str, selection: &super::model::Selection) -> bool {
        self.roles.get(role_id).is_some_and(|role| {
            role.aliases.contains(&selection.alias)
                && role.efforts.contains(&selection.effort)
                && self.nodes.get(&role.default.node).is_some_and(|node| {
                    node.enabled
                        && self
                            .runners
                            .get(&node.runner)
                            .is_some_and(|runner| runner.enabled)
                        && self.aliases.get(&selection.alias).is_some_and(|alias| {
                            alias.enabled
                                && node.providers.contains(&alias.provider)
                                && (self.routing.seat_mode != SeatMode::Neutral
                                    || self.node_supports_alias(node, alias))
                                && role.providers.contains(&alias.provider)
                                && alias
                                    .efforts
                                    .get(&selection.effort)
                                    .is_some_and(|effort| effort.verified == VerifiedLevel::Live)
                        })
                })
        })
    }
}

use arr_types::environment::{contains_case, env_key_ok};

#[cfg(test)]
mod context_tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn mcp_limits_and_switch_survive_v3_alias_persistence(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let mut raw: Value =
            serde_json::from_str(include_str!("../../../../config/model-aliases.json"))?;
        let load =
            |value: &Value| load_config(value.to_string().as_bytes()).map(|(c, _)| c.context.mcp);
        let defaults = load(&raw).map_err(|_| "invalid defaults")?;
        assert!(defaults.enabled);
        assert_eq!(defaults.max_response_bytes, 65536);
        for invalid in [0, 65537] {
            raw["context"] = json!({"mcp":{"maxResponseBytes":invalid}});
            assert!(load(&raw).is_err());
        }
        raw["context"] = json!({"mcp":{"enabled":false,"maxResponseBytes":4096}});
        let dir = tempfile::tempdir()?;
        let legacy = dir.path().join("aliases.json");
        let overrides = dir.path().join("overrides.json");
        std::fs::write(&legacy, raw.to_string())?;
        let paths = crate::paths::AppPaths {
            data_dir: dir.path().into(),
            db_path: dir.path().join("app.db"),
            aliases_path: legacy.clone(),
            config_dir: dir.path().into(),
            log_dir: dir.path().into(),
            temp_dir: dir.path().into(),
            sandbox_work_dir: dir.path().into(),
        };
        let db = crate::storage::Storage::init(&paths)?;
        crate::config_v3::migrate_legacy_aliases_to_v3(&db, &legacy, &overrides).await?;
        let registry = crate::aliases::ModelAliasRegistry::watch(&overrides, |_| {});
        let config = registry.config()?;
        assert!(!config.context.mcp.enabled);
        assert_eq!(config.context.mcp.max_response_bytes, 4096);
        Ok(())
    }
}
