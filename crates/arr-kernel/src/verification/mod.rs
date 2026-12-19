//! Phase-independent rules for the repository verification profile.

pub mod ast_grep;
mod execute;
mod log;
pub(crate) mod queue;
pub(crate) mod race;
mod remote;
pub(crate) use execute::{freeze, run_card, VerifyCardJob};
pub use log::clip_verify_log;

use std::{fs, io::Read, path::Path};

pub(crate) use arr_kernel_api::verify::valid_check_id;
use arr_kernel_api::verify::{valid_changed_path, VerifyDefaultsSpec, VerifyProfileSpec};

#[derive(Clone, Default, serde::Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct VerifierNeeds {
    pub package_sources: Vec<String>,
    pub local_sockets: bool,
}

pub type ProfileDecoder = fn(&str) -> Result<(String, VerifierNeeds), AppError>;

/// Keep the frozen L1 check schema unchanged. The composition root decodes
/// only the sandbox table; gates still validates every executable and argument.
#[derive(Clone)]
pub(crate) struct ProfileVerifier {
    pub provider: std::sync::Arc<dyn arr_kernel_api::VerifierProvider>,
    pub decode: Option<ProfileDecoder>,
}

impl ProfileVerifier {
    pub fn parse_profile(&self, source: &str) -> Result<VerifyProfileSpec, AppError> {
        Ok(self.parse(source)?.0)
    }

    pub fn parse(&self, source: &str) -> Result<(VerifyProfileSpec, VerifierNeeds), AppError> {
        match self.decode {
            Some(decode) => {
                let (config, needs) = decode(source)?;
                Ok((self.provider.parse_profile(&config)?, needs))
            }
            None => Ok((
                self.provider.parse_profile(source)?,
                VerifierNeeds::default(),
            )),
        }
    }
}

impl std::ops::Deref for ProfileVerifier {
    type Target = dyn arr_kernel_api::VerifierProvider;
    fn deref(&self) -> &Self::Target {
        self.provider.as_ref()
    }
}

tokio::task_local! {
    pub(crate) static VERIFIER_NEEDS: VerifierNeeds;
}

pub fn verifier_needs() -> VerifierNeeds {
    VERIFIER_NEEDS.try_with(Clone::clone).unwrap_or_default()
}

/// Network access is opt-in. Local sockets require an isolated Linux net namespace.
pub fn verifier_policy(
    cwd: &std::path::Path,
    home: &std::path::Path,
    sources: Vec<String>,
    local_sockets: bool,
) -> arr_kernel_api::sandbox::SandboxPolicy {
    use arr_kernel_api::sandbox::{FsStrength, NetNeed, SandboxPolicy};
    SandboxPolicy {
        read_roots: vec![],
        write_roots: vec![cwd.to_owned(), home.to_owned()],
        deny_roots: vec![],
        home: home.to_owned(),
        state_dir: None,
        env_allow: vec![],
        net: if sources.is_empty() {
            NetNeed::Offline
        } else {
            NetNeed::Proxy {
                allow_hosts: sources,
            }
        },
        local_sockets,
        min_fs: if local_sockets {
            FsStrength::Strong
        } else {
            FsStrength::Standard
        },
    }
}
use ignore::gitignore::{Gitignore, GitignoreBuilder};

use crate::error::{AppError, ErrorCode};

pub fn validate_verify_profile(profile: &VerifyProfileSpec) -> Result<(), AppError> {
    profile.validate_fields()?;
    for check in &profile.checks {
        if check.id == ast_grep::CHECK {
            return Err(invalid("Reserved memory verification check ID"));
        }
        WhenChanged::compile(&check.when_changed)?;
    }
    Ok(())
}

/// `self_heal_max` is an unsigned round count. Zero is unlimited, subject to the run budget.
pub fn next_self_heal_round(defaults: &VerifyDefaultsSpec, round: u32) -> Option<u32> {
    if defaults.self_heal_max != 0 && round >= defaults.self_heal_max {
        return None;
    }
    round.checked_add(1)
}

pub const UNLIMITED_HEAL_NOTICE: &str =
    "Automatic retries have no round limit and can continue until the run budget is exhausted.";

pub use arr_kernel_api::exec::validate_verifier_argv as validate_argv;

/// Root-anchored, case-sensitive file globs with `/` separators and `**` recursion.
/// Empty patterns mean the check always runs. Gitignore negation is not supported.
pub struct WhenChanged(Option<Gitignore>);

impl WhenChanged {
    pub fn compile(patterns: &[String]) -> Result<Self, AppError> {
        if patterns.is_empty() {
            return Ok(Self(None));
        }
        let mut builder = GitignoreBuilder::new("");
        builder.allow_unclosed_class(false);
        for pattern in patterns {
            if !valid_changed_path(pattern)
                || pattern.starts_with(['!', '#'])
                || pattern.trim() != pattern
            {
                return Err(invalid("Invalid when_changed path or glob"));
            }
            builder
                .add_line(None, &format!("/{pattern}"))
                .map_err(|_| invalid("Invalid when_changed glob"))?;
        }
        builder
            .build()
            .map(|glob| Self(Some(glob)))
            .map_err(|_| invalid("Invalid when_changed glob"))
    }

    pub fn matches(&self, changed_files: &[String]) -> Result<bool, AppError> {
        let mut matched = self.0.is_none();
        for path in changed_files {
            if !valid_changed_path(path) {
                return Err(invalid("Changed file must be a repository-relative path"));
            }
            matched |= self
                .0
                .as_ref()
                .is_some_and(|globs| globs.matched(path, false).is_ignore());
        }
        Ok(matched)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifySuggestion {
    pub run: Vec<String>,
    pub message: &'static str,
}

/// Suggest verified manifest conventions without executing anything or modifying the repository.
pub fn detect_verify_suggestions(root: &Path) -> Vec<VerifySuggestion> {
    let mut suggestions = Vec::new();
    let is_file = |path: &Path| path.symlink_metadata().is_ok_and(|meta| meta.is_file());
    if is_file(&root.join("Cargo.toml")) {
        suggestions.push(VerifySuggestion {
            run: vec!["cargo".into(), "test".into()],
            message: "Cargo.toml found. Consider running cargo test.",
        });
    }
    let package = root.join("package.json");
    if is_file(&package) && has_npm_test_script(&package) {
        let (command, message) = if cfg!(windows) {
            ("npm.exe", "package.json defines a test script. Verify requires a native npm.exe or an explicit node.exe invocation of npm-cli.js; npm.cmd is not allowed.")
        } else {
            (
                "npm",
                "package.json defines a test script. Consider running npm test.",
            )
        };
        suggestions.push(VerifySuggestion {
            run: vec![command.into(), "test".into()],
            message,
        });
    }
    suggestions
}

fn has_npm_test_script(path: &Path) -> bool {
    const MAX_MANIFEST_BYTES: u64 = 1 << 20;
    let Ok(file) = fs::File::open(path) else {
        return false;
    };
    let mut manifest = Vec::new();
    if file
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut manifest)
        .is_err()
        || manifest.len() as u64 > MAX_MANIFEST_BYTES
    {
        return false;
    }
    serde_json::from_slice::<serde_json::Value>(&manifest).is_ok_and(|json| {
        json["scripts"]["test"]
            .as_str()
            .is_some_and(|script| !script.trim().is_empty())
    })
}

fn invalid(message: &'static str) -> AppError {
    AppError::new(ErrorCode::ConfigInvalid, message)
}
