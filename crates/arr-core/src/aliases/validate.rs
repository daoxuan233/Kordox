use std::{collections::BTreeSet, path::Path, sync::OnceLock};

use serde_json::Value;

use crate::{
    ipc::dto::{AliasIssue, Effort, IssueLevel, Role, VerifiedLevel},
    runner::contract::RunnerKind,
};

use super::{
    args::{inspect, path_ok, readonly_args_are_safe, TemplateError, EXEC_SLOTS},
    model::{
        enum_id, AliasConfig, EffortDelivery, EnvConfig, EnvStrip, Executable, Node, Runner,
        ANTHROPIC, CODEX_EFFORT_ARGS, ENV_STRIP_NAME, ENV_STRIP_PATTERN, SANDBOX_PROFILE,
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

    static SCHEMA_TREE: OnceLock<Option<Value>> = OnceLock::new();
    if let Some(schema) = SCHEMA_TREE.get_or_init(|| serde_json::from_str(SCHEMA).ok()) {
        inspect_fields(&mut raw, schema, schema, "", &mut issues);
    }
    let Ok(config) = serde_json::from_value(raw) else {
        issues.error(
            "CONFIG_INVALID",
            "",
            "Configuration does not match the v2 field types",
        );
        return Err(issues.0);
    };
    validate(&config, &mut issues);
    if issues
        .0
        .iter()
        .any(|issue| issue.level == IssueLevel::Error)
    {
        Err(issues.0)
    } else {
        Ok((config, issues.0))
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
        if let Some(entry) = spec.get("additionalProperties") {
            // In a typed map, a string notes entry is metadata unless strings are its values.
            if entry.get("type").and_then(Value::as_str) != Some("string")
                && map.get("notes").is_some_and(Value::is_string)
            {
                map.remove("notes");
            }
        }
        for (key, child) in map {
            let field_path = format!("{path}/{}", key.replace('~', "~0").replace('/', "~1"));
            if let Some(field) = spec
                .get("properties")
                .and_then(|fields| fields.get(key))
                .or_else(|| spec.get("additionalProperties"))
            {
                inspect_fields(child, field, root, &field_path, issues);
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

fn validate(config: &AliasConfig, issues: &mut Issues) {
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
    if config.policies.allow_local_anthropic {
        issues.warn(
            "V-19",
            "/policies/allowLocalAnthropic",
            "Local Anthropic policy lock is disabled",
        );
    }
    if !(1..=131_072).contains(&config.limits.max_prompt_bytes)
        || config.limits.history_max_bytes > config.limits.max_prompt_bytes / 2
    {
        issues.error(
            "V-13",
            "/limits",
            "Prompt or history byte limit is out of range",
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
        if let Some(profile) = executable.profiles.get(SANDBOX_PROFILE) {
            let codex_local = config.roles.get("codex").is_some_and(|role| {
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
            if id != "codex" || !codex_local || !executable.sandbox_template_is_safe(profile) {
                issues.error(
                    "V-21",
                    &format!("{path}/profiles/{SANDBOX_PROFILE}"),
                    "Sandbox writes require Codex, a local runner and the controlled workspace-write argv",
                );
            }
        }
        if !config.policies.allow_local_anthropic
            && executable.anthropic_only()
            && executable.local_enabled
        {
            issues.error(
                "V-19",
                &path,
                "Anthropic-only executable cannot be enabled locally",
            );
        }
    }
    for (id, runner) in &config.runners {
        let path = format!("/runners/{id}");
        check_id(id, &path, issues);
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
                    || executable.is_some_and(|exe| exe.bridge_agent.is_some()))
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
        let path = format!("/roles/{id}");
        check_id(id, &path, issues);
        check_provider_ids(&role.providers, &format!("{path}/providers"), issues);
        if enum_id::<Role>(id).is_none() {
            issues.error("V-08", &path, "Role is not supported by the IPC contract");
        }
        for effort in &role.efforts {
            check_effort(&efforts, effort, &format!("{path}/efforts"), issues);
        }
        check_effort(
            &efforts,
            &role.default.effort,
            &format!("{path}/default/effort"),
            issues,
        );
        let mut anthropic = false;
        for id in &role.aliases {
            match config.aliases.get(id) {
                Some(alias) if alias.enabled => {
                    anthropic |= alias.provider == ANTHROPIC;
                    if !role.providers.contains(&alias.provider) {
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
        for id in &role.nodes {
            if let Some(node) = config.nodes.get(id) {
                if !role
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
                if !config.policies.allow_local_anthropic
                    && anthropic
                    && enum_id(&node.runner) == Some(RunnerKind::Local)
                {
                    issues.error(
                        "V-19",
                        &format!("{path}/nodes"),
                        "Role mixes Anthropic aliases and local nodes",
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
        let path = format!("{path}/default");
        if !role.aliases.contains(&default.alias)
            || !role.efforts.contains(&default.effort)
            || !role.nodes.contains(&default.node)
            || !alias.is_some_and(|alias| {
                alias.enabled
                    && role.providers.contains(&alias.provider)
                    && alias.efforts.contains_key(&default.effort)
                    && node.is_some_and(|node| {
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
                    })
            })
        {
            issues.error(
                "V-08",
                &path,
                "Default alias, effort, and node are incompatible",
            );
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
    if kind == Some(RunnerKind::MacBridge) {
        if !node.bridge_node.as_ref().is_some_and(|name| {
            (1..=64).contains(&name.len())
                && name
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || b"._-".contains(&ch))
        }) {
            issues.error("V-17", &path, "Invalid bridge node name");
        }
        if !node.agents.iter().all(|id| {
            config.executables.get(id).is_some_and(|exe| {
                exe.bridge_agent
                    .as_ref()
                    .is_some_and(|agent| !agent.is_empty())
            })
        }) {
            issues.error(
                "V-17",
                &path,
                "Bridge node agents must reference bridge-capable executables",
            );
        }
    }
    if !config.policies.allow_local_anthropic
        && kind == Some(RunnerKind::Local)
        && node.providers.iter().any(|provider| provider == ANTHROPIC)
    {
        issues.error("V-19", &path, "Local nodes cannot advertise Anthropic");
    }
}

fn check_executable(id: &str, exe: &Executable, strip: &EnvStrip, path: &str, issues: &mut Issues) {
    check_provider_ids(
        &exe.supports_providers,
        &format!("{path}/supportsProviders"),
        issues,
    );
    check_command(exe.command.as_deref(), exe.enabled, path, issues);
    check_bounds(exe.timeout_sec, exe.max_concurrent, path, issues);
    check_env(&exe.env, strip, path, issues);
    check_optional_arg(
        exe.bridge_agent.as_deref(),
        &format!("{path}/bridgeAgent"),
        issues,
    );
    if exe.enabled && exe.local_enabled && exe.invoke.is_none() {
        issues.error(
            "V-04",
            path,
            "Enabled local executable requires an invocation template",
        );
    }
    if let Some(invoke) = &exe.invoke {
        let effort_safe = (id == "codex" && invoke.effort_args == CODEX_EFFORT_ARGS)
            || readonly_args_are_safe(invoke.effort_args.iter().map(String::as_str));
        if !readonly_args_are_safe(invoke.base_args.iter().map(String::as_str))
            || !effort_safe
            || !readonly_args_are_safe(invoke.prompt.arg_marker.as_deref())
        {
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
            // V-21 checks the whole argv, including the two fixed TOML literals.
            continue;
        }
        if !readonly_args_are_safe(profile.extra_args.iter().map(String::as_str)) {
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
        Some(command) if command_is_path(command) && !path_ok(Path::new(command)) => {
            issues.error("V-16", &path, "Invalid absolute command path");
        }
        Some(command) if !command_is_path(command) && !command.is_empty() => {
            check_optional_arg(Some(command), &path, issues);
        }
        _ => {}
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

use arr_drivers::environment::{contains_case, env_key_ok};
