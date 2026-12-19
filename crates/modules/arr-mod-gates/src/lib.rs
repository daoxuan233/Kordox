use std::{
    collections::BTreeSet,
    sync::{Arc, LazyLock},
    time::Duration,
};

use arr_kernel_api::{
    verify::{VerifierProvider, CAP_VERIFIER},
    AppError, ErrorCode, Hook, HookCtx, HookOutcome, HookPoint, KernelModule, ModuleManifest,
    Registrar,
};
mod verifier;
use arr_types::harvest::{scope_key, ScanInput, GATES_HOOK};
use async_trait::async_trait;
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

type Scanner = fn(&ScanInput) -> Value;

/// The composition root lends the kernel's immutable Git scan input to this hook.
#[derive(Clone)]
pub struct GatesModule(pub fn(Scanner) -> Option<Value>);

impl KernelModule for GatesModule {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "gates",
            version: env!("CARGO_PKG_VERSION"),
            api: arr_kernel_api::API_REQ,
            provides: &[CAP_VERIFIER],
            requires: &[],
        }
    }

    fn register(&self, registrar: &mut dyn Registrar) -> Result<(), AppError> {
        let verifier: Arc<dyn VerifierProvider> = Arc::new(verifier::Verifier);
        registrar.provide_typed(CAP_VERIFIER, Arc::new(verifier))?;
        registrar.hook(
            HookPoint::AfterHarvest,
            0,
            Duration::from_secs(5),
            Arc::new(self.clone()),
        );
        Ok(())
    }
}

#[async_trait]
impl Hook for GatesModule {
    fn id(&self) -> &'static str {
        GATES_HOOK
    }

    async fn call(&self, ctx: &mut HookCtx<'_>) -> Result<HookOutcome, AppError> {
        if !matches!(ctx, HookCtx::AfterHarvest { .. }) {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Unexpected harvest hook point",
            ));
        }
        (self.0)(scan)
            .map(|findings| HookOutcome::Amend(json!({"harvestFindings": findings})))
            .ok_or_else(|| AppError::new(ErrorCode::SandboxViolation, "Missing harvest scan input"))
    }
}

pub fn scan(input: &ScanInput) -> Value {
    let scope: BTreeSet<_> = input
        .write_scope
        .iter()
        .map(|path| scope_key(path))
        .collect();
    let mut findings = Vec::new();
    for change in &input.changes {
        let path = &change.path;
        for value in RULES.iter().flat_map(|rule| rule.find_iter(path)) {
            secret(&mut findings, path, 1, value.as_str().as_bytes());
        }
        let key = scope_key(path);
        if !scope.contains(&key) {
            findings.push(json!({"checkId": "write_scope", "path": path}));
        }
        if change.symlink {
            findings.push(json!({"checkId": "symlink", "path": path}));
        }
        if sensitive_path(&key)
            || change.package_json.as_ref().is_some_and(|change| {
                match (
                    scripts(change.before.as_deref()),
                    scripts(change.after.as_deref()),
                ) {
                    (Ok(a), Ok(b)) => a != b,
                    _ => true,
                }
            })
        {
            findings.push(json!({"checkId": "ci_lockfile", "path": path}));
        }
    }
    scan_added_lines(&input.patch, &mut findings);
    Value::Array(findings)
}

fn sensitive_path(path: &str) -> bool {
    let file = path.rsplit('/').next().unwrap_or(path);
    [
        ".github/workflows/",
        ".github/actions/",
        ".circleci/",
        ".buildkite/",
        ".azure-pipelines/",
        ".teamcity/",
        ".woodpecker/",
        ".kordox/",
    ]
    .iter()
    .any(|prefix| path.starts_with(prefix))
        || matches!(
            file.to_ascii_lowercase().as_str(),
            "cargo.lock"
                | "package-lock.json"
                | "npm-shrinkwrap.json"
                | "pnpm-lock.yaml"
                | "yarn.lock"
                | "bun.lock"
                | "bun.lockb"
                | "deno.lock"
                | "go.sum"
                | "go.work.sum"
                | "poetry.lock"
                | "uv.lock"
                | "pipfile.lock"
                | "pdm.lock"
                | "composer.lock"
                | "gemfile.lock"
                | "mix.lock"
                | "pubspec.lock"
                | "packages.lock.json"
                | "gradle.lockfile"
                | "flake.lock"
                | "build.rs"
                | "jenkinsfile"
                | ".gitlab-ci.yml"
                | ".gitlab-ci.yaml"
                | "azure-pipelines.yml"
                | "azure-pipelines.yaml"
                | ".travis.yml"
                | "appveyor.yml"
                | "bitbucket-pipelines.yml"
                | ".drone.yml"
                | "cloudbuild.yaml"
        )
}

fn scripts(bytes: Option<&[u8]>) -> Result<Option<Value>, serde_json::Error> {
    bytes
        .map(serde_json::from_slice::<Value>)
        .transpose()
        .map(|value| value.and_then(|value| value.get("scripts").cloned()))
}

// Keep these five rules aligned with scripts/secret-scan.mjs. The additional
// entropy rule is intentionally scoped to tokens in additions, not context.
static RULES: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"\b(?:sk-[A-Za-z0-9_-]{16,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}|AIza[A-Za-z0-9_-]{28,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b",
        r"(?i)\bBearer[ \t]+[A-Za-z0-9._~+/-]{16,}=*",
        r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[ \t]*\\(?:r\\)?n[ \t]*[A-Za-z0-9+/=]{8,}",
        r#"(?i)(?:[a-z]:[\\/]+Users[\\/]+|(?:^|[\s"'=(\x60])/(?:Users|home)/)[^\s/\\<>"'\x60]+"#,
        r"(?i)[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s@]+@[^/\s]+",
    ].into_iter().map(rule).collect()
});
static PEM_HEADER: LazyLock<Regex> =
    LazyLock::new(|| rule(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[ \t]*$"));
static PEM_BODY: LazyLock<Regex> = LazyLock::new(|| rule(r"^[ \t]*[A-Za-z0-9+/=]{8,}"));
static TOKEN: LazyLock<Regex> = LazyLock::new(|| rule(r"[A-Za-z0-9._~+/=-]{32,}"));

fn rule(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|err| panic!("Invalid built-in harvest regex: {err}"))
}

fn high_entropy(token: &str) -> bool {
    let mut counts = [0_u64; 128];
    for byte in token.bytes() {
        counts[usize::from(byte)] += 1;
    }
    let len = token.len() as f64;
    counts
        .into_iter()
        .filter(|&count| count != 0)
        .map(|count| {
            let p = count as f64 / len;
            -p * p.log2()
        })
        .sum::<f64>()
        >= 4.0
}

fn secret(findings: &mut Vec<Value>, path: &str, line: u64, value: &[u8]) {
    findings.push(json!({
        "checkId": "secret", "path": path, "line": line, "fingerprint": hex::encode(Sha256::digest(value))
    }));
}

fn scan_added_lines(patch: &[u8], findings: &mut Vec<Value>) {
    let text = String::from_utf8_lossy(patch);
    let mut file = None;
    let mut hunk = None;
    let mut pem = None;
    for line in text.lines() {
        if let Some((old, new, number)) = &mut hunk {
            if *old == 0 && *new == 0 {
                hunk = None;
            } else {
                match line.as_bytes().first() {
                    Some(b'+') => {
                        let added = &line[1..];
                        if let Some(path) = file {
                            if let Some((at, header)) = pem.take() {
                                if PEM_BODY.is_match(added) {
                                    secret(
                                        findings,
                                        path,
                                        at,
                                        format!("{header}\n{added}").as_bytes(),
                                    );
                                }
                            }
                            pem = PEM_HEADER.find(added).map(|m| (*number, m.as_str()));
                            let matches: BTreeSet<_> = RULES
                                .iter()
                                .flat_map(|rule| rule.find_iter(added))
                                .chain(TOKEN.find_iter(added).filter(|m| high_entropy(m.as_str())))
                                .map(|m| m.as_str())
                                .collect();
                            for value in matches {
                                secret(findings, path, *number, value.as_bytes());
                            }
                        }
                        *number += 1;
                        *new -= 1;
                    }
                    Some(b'-') => {
                        *old -= 1;
                    }
                    Some(b' ') => {
                        *old -= 1;
                        *new -= 1;
                        *number += 1;
                        pem = None;
                    }
                    _ => (),
                }
                continue;
            }
        }
        if line.starts_with("diff --git ") {
            file = None;
            pem = None;
        } else if let Some(path) = line.strip_prefix("+++ b/") {
            file = Some(path.trim_end_matches('\t'));
        } else if let Some(header) = line.strip_prefix("@@ -") {
            let parse = |extent: &str| {
                let (start, count) = extent.split_once(',').unwrap_or((extent, "1"));
                Some((start.parse::<u64>().ok()?, count.parse::<u64>().ok()?))
            };
            hunk = header.split_once(" +").and_then(|(left, right)| {
                let (_, old) = parse(left)?;
                let (number, new) = parse(right.split_once(' ')?.0)?;
                if pem.is_some_and(|(at, _)| at + 1 != number) {
                    pem = None;
                }
                Some((old, new, number))
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arr_types::harvest::{Change, PackageJsonChange};

    #[test]
    fn findings_after_large_diff_are_complete_and_redacted() {
        let cloud = ["AK", "IA", "ABCDEFGHIJKLMNOP"].concat();
        let deleted = ["gh", "p_", "deletedCredentialOnly123"].concat();
        let entropy = ["Q8fXzM1h", "YtJs5LUv", "b2cWdZp6", "T0nGk7ER"].concat();
        let large = "plain contents\n".repeat(5_000).replace('\n', "\n+");
        let patch = format!(
            "diff --git a/a b/a\n+++ b/a\n@@ -0,0 +1,5000 @@\n+{}\
             diff --git a/z b/z\n+++ b/z\n@@ -1 +1,2 @@\n-{deleted}\n+{cloud}\n+{entropy}\n",
            large.trim_end_matches('+')
        );
        assert!(patch.len() > 64 * 1024);
        let changes = [
            ("a", false),
            ("z", true),
            (".github/workflows/ci.yml", false),
            ("nested/Cargo.lock", false),
            (".kordox/verify.toml", false),
        ]
        .into_iter()
        .map(|(path, symlink)| Change {
            path: path.into(),
            symlink,
            package_json: None,
        })
        .collect();
        let result = scan(&ScanInput {
            write_scope: vec!["a".into()],
            changes,
            patch: patch.into_bytes(),
        });
        let rows = result.as_array().unwrap();
        let secrets: Vec<_> = rows
            .iter()
            .filter(|row| row["checkId"] == "secret")
            .collect();
        assert_eq!(secrets.len(), 2);
        for (row, line, token) in [(secrets[0], 1, &cloud), (secrets[1], 2, &entropy)] {
            assert_eq!(row["path"], "z");
            assert_eq!(row["line"], line);
            assert_eq!(
                row["fingerprint"],
                hex::encode(Sha256::digest(token.as_bytes()))
            );
        }
        let serialized = result.to_string();
        assert!([cloud, deleted, entropy]
            .iter()
            .all(|value| !serialized.contains(value)));
        for (check, count) in [("write_scope", 4), ("ci_lockfile", 3), ("symlink", 1)] {
            assert_eq!(
                rows.iter().filter(|row| row["checkId"] == check).count(),
                count
            );
        }
    }

    #[test]
    fn package_metadata_without_a_scripts_change_is_not_a_ci_finding() {
        let input = |after: &[u8]| ScanInput {
            write_scope: vec!["package.json".into()],
            changes: vec![Change {
                path: "package.json".into(),
                symlink: false,
                package_json: Some(PackageJsonChange {
                    before: Some(br#"{"scripts":{"test":"test"}} "#.to_vec()),
                    after: Some(after.to_vec()),
                }),
            }],
            patch: Vec::new(),
        };
        assert_eq!(
            scan(&input(br#"{"version":"1","scripts":{"test":"test"}}"#)),
            json!([])
        );
        assert_eq!(
            scan(&input(br#"{"scripts":{"test":"other"}}"#)),
            json!([{"checkId":"ci_lockfile","path":"package.json"}])
        );
    }
}
