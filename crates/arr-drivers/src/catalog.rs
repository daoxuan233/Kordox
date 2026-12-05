//! Read-only driver defaults packaged with the application.

use std::collections::BTreeMap;

use serde_json::Value;

const CATALOG: &[(&str, &str)] = &[
    ("agy", include_str!("../../../catalog/drivers/agy.json")),
    (
        "claude",
        include_str!("../../../catalog/drivers/claude.json"),
    ),
    ("codex", include_str!("../../../catalog/drivers/codex.json")),
];

pub fn builtin_drivers() -> serde_json::Result<BTreeMap<String, Value>> {
    CATALOG
        .iter()
        .map(|(id, template)| Ok(((*id).to_owned(), serde_json::from_str(template)?)))
        .collect()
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
