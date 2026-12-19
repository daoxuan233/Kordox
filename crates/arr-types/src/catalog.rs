//! Read-only driver defaults packaged with the application.

use std::{collections::BTreeMap, sync::LazyLock};

use serde::Deserialize;
use serde_json::Value;

use crate::runner::contract::ParserId;

const CATALOG: &[(&str, &str)] = &[
    ("agy", include_str!("../../../catalog/drivers/agy.json")),
    (
        "claude",
        include_str!("../../../catalog/drivers/claude.json"),
    ),
    ("codex", include_str!("../../../catalog/drivers/codex.json")),
];

/// Optional native executable overrides, keyed by the exact Windows sibling name.
pub const WINDOWS_NATIVE_PATHS: &[(&str, &str)] = &[("codex.exe", "CODEX_CLI_PATH")];

pub fn builtin_drivers() -> serde_json::Result<BTreeMap<String, Value>> {
    CATALOG
        .iter()
        .map(|(id, template)| Ok(((*id).to_owned(), serde_json::from_str(template)?)))
        .collect()
}

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutableInvoke {
    pub base_args: Vec<String>,
    pub effort_delivery: EffortDelivery,
    pub effort_args: Vec<String>,
    pub prompt: Prompt,
    pub parser: ParserId,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EffortDelivery {
    ModelSuffix,
    Args,
}

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    pub mode: PromptMode,
    pub arg_marker: Option<String>,
    pub close_stdin: Option<bool>,
    pub max_bytes: Option<usize>,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PromptMode {
    Stdin,
    Arg,
    FileRef,
    Pointer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Carrier {
    Native,
    Wrap,
}

#[derive(PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogProfile {
    pub extra_args: Vec<String>,
    #[serde(default)]
    pub node_tail: Vec<String>,
    #[serde(default)]
    pub reads_workspace: bool,
    pub carrier: Option<Carrier>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogNetwork {
    pub api_hosts: Vec<String>,
    pub web_tools_args: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogDriver {
    network: CatalogNetwork,
    invoke: ExecutableInvoke,
    profiles: BTreeMap<String, CatalogProfile>,
    resume_args: Option<Vec<String>>,
}

#[derive(Clone, Copy)]
pub struct PinnedTemplate {
    pub invoke: &'static ExecutableInvoke,
    pub profile: &'static CatalogProfile,
    pub resume_args: Option<&'static [String]>,
}

/// Only the embedded bytes define trusted argv. In particular, never consult
/// the mutable catalogue assembled from v3 user patches here.
fn pinned_driver(driver: &str) -> Option<&'static CatalogDriver> {
    static PINNED: LazyLock<serde_json::Result<BTreeMap<&str, CatalogDriver>>> =
        LazyLock::new(|| {
            CATALOG
                .iter()
                .map(|&(id, json)| Ok((id, serde_json::from_str(json)?)))
                .collect()
        });
    PINNED.as_ref().ok()?.get(driver)
}

pub fn pinned_network(driver: &str) -> Option<&'static CatalogNetwork> {
    Some(&pinned_driver(driver)?.network)
}

pub fn pinned_template(driver: &str, profile: &str) -> Option<PinnedTemplate> {
    let spec = pinned_driver(driver)?;
    Some(PinnedTemplate {
        invoke: &spec.invoke,
        profile: spec.profiles.get(profile)?,
        resume_args: spec.resume_args.as_deref(),
    })
}

pub fn pinned_node_template(driver: &str, profile: &str) -> Option<PinnedTemplate> {
    pinned_template(driver, profile).filter(|pin| pin.invoke.prompt.mode == PromptMode::Stdin)
}

pub fn pinned_templates(profile: &str) -> impl Iterator<Item = PinnedTemplate> + '_ {
    CATALOG
        .iter()
        .filter_map(move |(id, _)| pinned_template(id, profile))
}

/// CNP delivers prompts only over stdin, even when a local CLI supports other modes.
pub fn node_profile<'a, T>(mode: &str, profile: Option<&'a T>) -> Option<&'a T> {
    profile.filter(|_| mode == "stdin")
}

pub fn node_profile_spec<'a>(driver: &'a Value, key: &str) -> Option<&'a Value> {
    node_profile(
        driver["invoke"]["prompt"]["mode"].as_str()?,
        driver["profiles"].get(key).filter(|p| p.is_object()),
    )
}

/// Apply the target OS to catalog profiles after validating the original argv.
pub fn platform_profile_args(args: &[String], os: &str) -> Vec<String> {
    let mut result = Vec::with_capacity(args.len());
    let mut args = args.iter().peekable();
    while let Some(arg) = args.next() {
        if os != "windows"
            && arg == "-c"
            && args
                .peek()
                .is_some_and(|next| next.starts_with("windows.sandbox="))
        {
            args.next();
        } else {
            result.push(arg.clone());
        }
    }
    result
}
