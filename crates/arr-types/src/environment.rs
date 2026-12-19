use crate::{
    error::{AppError, ErrorCode},
    runner::contract::EnvPlan,
};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    env,
};

type PassthroughAllowlist = BTreeMap<String, Vec<String>>;
pub const ENV_STRIP_PATTERN: &str = "*_API_KEY";
pub const ENV_STRIP_NAME: &str = "ANTHROPIC_AUTH_TOKEN";
#[derive(Clone, Default, Deserialize)]
pub struct EnvStrip {
    pub patterns: Vec<String>,
    pub names: Vec<String>,
}

impl EnvStrip {
    pub fn effective(&self) -> Self {
        fn union(values: &[String], required: &str) -> Vec<String> {
            let mut keys = vec![required.to_owned()];
            for value in values {
                if !keys.iter().any(|key| key.eq_ignore_ascii_case(value)) {
                    keys.push(value.clone());
                }
            }
            keys
        }
        Self {
            patterns: union(&self.patterns, ENV_STRIP_PATTERN),
            names: union(&self.names, ENV_STRIP_NAME),
        }
    }

    pub fn matches(&self, name: &str) -> bool {
        self.names.iter().any(|key| key.eq_ignore_ascii_case(name))
            || self
                .patterns
                .iter()
                .any(|pattern| glob_matches(pattern, name))
    }
}

// Environment globs support '*' and '?'; compare ASCII case-insensitively.
fn glob_matches(pattern: &str, name: &str) -> bool {
    let (pattern, name) = (pattern.as_bytes(), name.as_bytes());
    let (mut p, mut n) = (0, 0);
    let mut star = None;
    while n < name.len() {
        match pattern.get(p) {
            Some(b'*') => {
                p += 1;
                star = Some((p, n));
            }
            Some(ch) if *ch == b'?' || ch.eq_ignore_ascii_case(&name[n]) => {
                p += 1;
                n += 1;
            }
            _ => match star {
                Some((after_star, consumed)) => {
                    p = after_star;
                    n = consumed + 1;
                    star = Some((p, n));
                }
                None => return false,
            },
        }
    }
    pattern[p..].iter().all(|ch| *ch == b'*')
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvConfig {
    #[serde(default = "default_inherit")]
    pub inherit: bool,
    #[serde(default)]
    pub remove: Vec<String>,
    #[serde(default)]
    pub set: BTreeMap<String, String>,
    #[serde(default)]
    pub warn_if_missing_any_of: Vec<String>,
}

impl Default for EnvConfig {
    fn default() -> Self {
        Self {
            inherit: true,
            remove: Vec::new(),
            set: BTreeMap::new(),
            warn_if_missing_any_of: Vec::new(),
        }
    }
}

fn default_inherit() -> bool {
    true
}

pub fn env_key_ok(key: &str) -> bool {
    !key.is_empty() && !key.contains(['=', '\0'])
}
/// Looks up only variable names. The supervisor applies inherit/clear, remove, then set.
pub fn env_plan(strip: &EnvStrip, config: &EnvConfig) -> Result<(EnvPlan, Vec<String>), AppError> {
    env_plan_for_driver(strip, config, &[])
}

pub fn env_plan_for_driver(
    strip: &EnvStrip,
    config: &EnvConfig,
    allow: &[String],
) -> Result<(EnvPlan, Vec<String>), AppError> {
    build_env_plan(
        strip,
        config,
        config
            .inherit
            .then(env::vars_os)
            .into_iter()
            .flatten()
            .filter_map(|(name, _)| name.into_string().ok()),
        allow,
    )
}

pub fn build_env_plan(
    strip: &EnvStrip,
    config: &EnvConfig,
    inherited_keys: impl IntoIterator<Item = String>,
    allow: &[String],
) -> Result<(EnvPlan, Vec<String>), AppError> {
    let strip = strip.effective();
    let mut set_keys = BTreeSet::new();
    for (key, value) in &config.set {
        if strip.matches(key)
            || !env_key_ok(key)
            || value.contains('\0')
            || !set_keys.insert(key.to_ascii_uppercase())
        {
            return Err(AppError::new(
                ErrorCode::ConfigInvalid,
                "Invalid environment override",
            ));
        }
    }
    let mut remove = BTreeSet::new();
    let mut final_keys = set_keys;
    if config.inherit {
        for key in inherited_keys {
            let folded = key.to_ascii_uppercase();
            if (strip.matches(&key) && !contains_case(allow, &key))
                || contains_case(&config.remove, &key)
            {
                remove.insert(key);
            } else {
                final_keys.insert(folded);
            }
        }
    }
    let mut warnings = Vec::new();
    if !config.warn_if_missing_any_of.is_empty()
        && !config
            .warn_if_missing_any_of
            .iter()
            .any(|key| final_keys.contains(&key.to_ascii_uppercase()))
    {
        warnings.push(format!(
            "None of these environment variables is set: {}",
            config.warn_if_missing_any_of.join(", ")
        ));
    }
    Ok((
        EnvPlan {
            inherit: config.inherit,
            remove: remove.into_iter().collect(),
            set: config.set.clone(),
        },
        warnings,
    ))
}

pub fn valid_driver_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || b"-_.".contains(&ch))
}

pub fn validate_allowlist(list: &PassthroughAllowlist) -> Result<(), AppError> {
    if list.len() > 128
        || list.iter().any(|(driver, names)| {
            !valid_driver_id(driver)
                || names.len() > 64
                || names.iter().any(|name| {
                    name.is_empty()
                        || name.len() > 128
                        || name.as_bytes()[0].is_ascii_digit()
                        || !name
                            .bytes()
                            .all(|ch| ch.is_ascii_alphanumeric() || ch == b'_')
                })
        })
    {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "Invalid driver or environment variable name in policy allowlist",
        ));
    }
    Ok(())
}
pub fn contains_case(names: &[String], name: &str) -> bool {
    names.iter().any(|key| key.eq_ignore_ascii_case(name))
}
