// Controller-side copy of arr-node-wire/src/lib.rs; kept in sync by tests/v12_m3_wire_parity.rs.
use std::{ffi::OsString, future::Future, path::Path};

use arr_cnp::node::{WorkspaceDiff, MAX_BUNDLE_BYTES};
use arr_types::{
    error::{AppError, ErrorCode},
    execution::EnvPlan,
};

use crate::transport::wire::io_error;

pub use arr_types::valid_oid;

pub const MAX_GIT_OUTPUT_BYTES: usize = 16 * 1024 * 1024;

/// Runs Git under a process supervisor and returns its standard output.
///
/// Implementations must enforce a 60-second timeout and cap captured stdout
/// at 16 MiB. On timeout or overflow, terminate the entire process tree
/// (`kill_tree` or equivalent) and return an error. A nonzero exit code
/// or missing exit code must also return an error, except exit 1 for a
/// no-index diff where it indicates that the trees differ.
pub trait GitRunner: Sync {
    fn run(
        &self,
        root: &Path,
        args: Vec<OsString>,
        env: EnvPlan,
        allow_difference: bool,
    ) -> impl Future<Output = Result<Vec<u8>, AppError>> + Send;
}

pub struct Git<R>(pub R);

#[cfg(test)]
#[tokio::test]
async fn capture_aborts_when_ctx_is_staged() -> Result<(), Box<dyn std::error::Error>> {
    use std::process::Command;
    struct Local;
    impl GitRunner for Local {
        async fn run(
            &self,
            root: &Path,
            args: Vec<OsString>,
            _: EnvPlan,
            _: bool,
        ) -> Result<Vec<u8>, AppError> {
            let output = Command::new("git")
                .current_dir(root)
                .args(args)
                .output()
                .map_err(io_error("git failed"))?;
            if !output.status.success() {
                return Err(conflict("fixture command failed"));
            }
            Ok(output.stdout)
        }
    }
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let git = Git(Local);
    git.command(root, &["init", "-q"]).await?;
    std::fs::create_dir_all(root.join(".kordox/ctx"))?;
    std::fs::write(root.join(".kordox/ctx/tracked.md"), b"tracked")?;
    git.command(root, &["add", "."]).await?;
    git.command(
        root,
        &[
            "-c",
            "user.name=fixture",
            "-c",
            "user.email=f@localhost",
            "commit",
            "-qm",
            "base",
        ],
    )
    .await?;
    let base = git.head(root).await?;
    std::fs::write(root.join(".kordox/ctx/stray"), b"keep")?;
    assert!(git
        .capture(root, &base)
        .await
        .is_err_and(|e| e.message.contains("managed context directory")));
    assert_eq!(Git(Local).head(root).await?, base);
    std::fs::remove_file(root.join(".kordox/ctx/stray"))?;
    std::fs::rename(root.join(".kordox/ctx/tracked.md"), root.join("renamed"))?;
    assert!(git
        .capture(root, &base)
        .await
        .is_err_and(|e| e.message.contains("managed context directory")));
    assert_eq!(Git(Local).head(root).await?, base);
    assert_eq!(std::fs::read(root.join("renamed"))?, b"tracked");
    Ok(())
}

impl<R: GitRunner> Git<R> {
    async fn command(&self, root: &Path, args: &[&str]) -> Result<Vec<u8>, AppError> {
        self.run(root, args, false).await
    }

    async fn run(
        &self,
        root: &Path,
        args: &[&str],
        allow_difference: bool,
    ) -> Result<Vec<u8>, AppError> {
        let null = if cfg!(windows) { "NUL" } else { "/dev/null" };
        let env = EnvPlan {
            inherit: true,
            remove: std::env::vars_os()
                .filter_map(|(name, _)| name.into_string().ok())
                .filter(|name| name.to_ascii_uppercase().starts_with("GIT_"))
                .collect(),
            set: [
                ("GIT_CONFIG_NOSYSTEM", "1"),
                ("GIT_CONFIG_GLOBAL", null),
                ("GIT_TERMINAL_PROMPT", "0"),
                ("GIT_NO_REPLACE_OBJECTS", "1"),
                ("GIT_ATTR_NOSYSTEM", "1"),
            ]
            .into_iter()
            .map(|(key, value)| (key.into(), value.into()))
            .collect(),
        };
        let args = [
            "-c",
            &format!("core.hooksPath={null}"),
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.autocrlf=false",
            "-c",
            "core.protectNTFS=true",
            "-c",
            "core.protectHFS=true",
            "-c",
            "gc.auto=0",
            "-c",
            "maintenance.auto=false",
            "-c",
            "core.quotePath=false",
        ]
        .into_iter()
        .chain(args.iter().copied())
        .map(Into::into)
        .collect();
        self.0.run(root, args, env, allow_difference).await
    }

    pub async fn head(&self, root: &Path) -> Result<String, AppError> {
        oid_output(
            &self
                .command(root, &["rev-parse", "--verify", "HEAD^{commit}"])
                .await?,
        )
    }

    pub async fn bundle(
        &self,
        root: &Path,
        path: &Path,
        base: Option<&str>,
    ) -> Result<String, AppError> {
        let oid = self.head(root).await?;
        let path_str = path_str(path)?;
        let mut args = vec!["bundle", "create", "--version=3", path_str, "HEAD"];
        let exclude;
        if let Some(base) = base {
            if !valid_oid(base) {
                return Err(conflict("Invalid bundle base"));
            }
            exclude = format!("^{base}");
            args.push(&exclude);
        }
        self.command(root, &args).await?;
        if self.advertised_head(root, path).await? != oid {
            return Err(conflict("Git HEAD changed during bundle creation"));
        }
        if tokio::fs::metadata(path)
            .await
            .map_err(io_error("Could not read Git bundle"))?
            .len()
            > MAX_BUNDLE_BYTES
        {
            return Err(conflict("Git bundle exceeds the transfer limit"));
        }
        Ok(oid)
    }

    async fn advertised_head(&self, root: &Path, path: &Path) -> Result<String, AppError> {
        let heads = self
            .command(root, &["bundle", "list-heads", path_str(path)?])
            .await?;
        let text = std::str::from_utf8(&heads).unwrap_or_default().trim_end();
        let Some((oid, "HEAD")) = text.split_once(' ') else {
            return Err(conflict("Bundle must advertise a single HEAD"));
        };
        oid_output(oid.as_bytes())
    }

    pub async fn unbundle(
        &self,
        root: &Path,
        path: &Path,
        expected: &str,
    ) -> Result<(), AppError> {
        if self.advertised_head(root, path).await? != expected {
            return Err(conflict("Bundle commit did not match the declared ID"));
        }
        self.command(root, &["bundle", "unbundle", path_str(path)?])
            .await?;
        self.command(root, &["cat-file", "-e", &format!("{expected}^{{commit}}")])
            .await?;
        Ok(())
    }

    pub async fn checkout_bundle(
        &self,
        root: &Path,
        path: &Path,
        base: &str,
    ) -> Result<(), AppError> {
        if !valid_oid(base) {
            return Err(conflict("Invalid Git base commit"));
        }
        let format = if base.len() == 40 { "sha1" } else { "sha256" };
        self.command(
            root,
            &["init", "--template=", &format!("--object-format={format}")],
        )
        .await?;
        self.unbundle(root, path, base).await?;
        self.verify_tree(root, base).await?;
        self.command(
            root,
            &["checkout", "--detach", "--no-recurse-submodules", base],
        )
        .await?;
        Ok(())
    }

    pub async fn verify_tree(&self, root: &Path, oid: &str) -> Result<(), AppError> {
        if !valid_oid(oid) {
            return Err(conflict("Invalid Git tree ID"));
        }
        let tree = self.command(root, &["ls-tree", "-r", "-z", oid]).await?;
        let mut names = std::collections::BTreeMap::new();
        for record in tree.split(|byte| *byte == 0).filter(|row| !row.is_empty()) {
            let record =
                std::str::from_utf8(record).map_err(|_| conflict("Git paths must be UTF-8"))?;
            let (meta, path) = record
                .split_once('\t')
                .ok_or_else(|| conflict("Invalid Git tree entry"))?;
            if !matches!(meta.split(' ').next(), Some("100644" | "100755"))
                || !safe_path(root, path)
            {
                return Err(conflict(
                    "Git tree contains a link, credential, submodule or unsupported path",
                ));
            }
            for prefix in path
                .match_indices('/')
                .map(|(at, _)| &path[..at])
                .chain([path])
            {
                if names
                    .insert(prefix.to_lowercase(), prefix)
                    .is_some_and(|old| old != prefix)
                {
                    return Err(conflict(
                        "Git paths collide on a case-insensitive filesystem",
                    ));
                }
            }
        }
        Ok(())
    }

    pub async fn capture(&self, root: &Path, base: &str) -> Result<String, AppError> {
        if self.head(root).await? != base {
            return Err(conflict("The node changed the workspace base ref"));
        }
        self.command(root, &["add", "-A", "--", "."]).await?;
        let changed = self
            .command(
                root,
                &[
                    "diff",
                    "--cached",
                    "--no-renames",
                    "--name-only",
                    "-z",
                    base,
                    "--",
                ],
            )
            .await?;
        if changed.split(|&b| b == 0).any(|p| {
            p.eq_ignore_ascii_case(b".kordox/ctx")
                || p.get(..12)
                    .is_some_and(|s| s.eq_ignore_ascii_case(b".kordox/ctx/"))
        }) {
            return Err(conflict(
                "Cannot capture changes in the managed context directory",
            ));
        }
        self.command(
            root,
            &[
                "-c",
                "user.name=Kordox",
                "-c",
                "user.email=asnode@localhost",
                "-c",
                "commit.gpgSign=false",
                "commit",
                "--allow-empty",
                "-m",
                "Kordox node output",
            ],
        )
        .await?;
        let head = self.head(root).await?;
        self.verify_result(root, base, &head).await?;
        Ok(head)
    }

    pub async fn verify_result(
        &self,
        root: &Path,
        base: &str,
        head: &str,
    ) -> Result<(), AppError> {
        if !valid_oid(base) || !valid_oid(head) {
            return Err(conflict("Invalid result commit ID"));
        }
        let parents = self
            .command(root, &["rev-list", "--parents", "-n", "1", head])
            .await?;
        let parents = std::str::from_utf8(&parents).unwrap_or_default().trim();
        if parents != format!("{head} {base}") {
            return Err(conflict(
                "Node output must be a single commit on the reviewed base",
            ));
        }
        self.verify_tree(root, head).await
    }

    pub async fn diff(
        &self,
        root: &Path,
        base: &str,
        head: &str,
    ) -> Result<WorkspaceDiff, AppError> {
        if !valid_oid(base) || !valid_oid(head) {
            return Err(conflict("Invalid diff commit ID"));
        }
        Ok(WorkspaceDiff {
            base: base.into(),
            head: head.into(),
            stat: self.diff_preview(root, base, head, "--stat").await?,
            patch: self.diff_preview(root, base, head, "--binary").await?,
        })
    }

    pub async fn context_diff(
        &self,
        root: &Path,
        base: &str,
        head: &str,
    ) -> Result<Vec<u8>, AppError> {
        if !valid_oid(base) || !valid_oid(head) {
            return Err(conflict("Invalid diff commit ID"));
        }
        self.diff_bytes(root, base, head, "--binary").await
    }

    /// Compare the immutable seed and harvested files, without importing
    /// either as a Git worktree (or running its configuration/filters).
    pub async fn snapshot_diff(&self, root: &Path) -> Result<Vec<u8>, AppError> {
        self.run(
            root,
            &[
                "diff",
                "--no-index",
                "--binary",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "--no-renames",
                "--",
                "before",
                "files",
            ],
            true,
        )
        .await
    }

    pub async fn publish(
        &self,
        root: &Path,
        span_id: &str,
        base: &str,
        result: &str,
    ) -> Result<String, AppError> {
        let span_id = crate::transport::wire::span_id(span_id)?;
        self.verify_result(root, base, result).await?;
        let reference = result_ref(&span_id);
        let worktrees = self
            .command(root, &["worktree", "list", "--porcelain", "-z"])
            .await?;
        if worktrees
            .split(|byte| *byte == 0)
            .any(|field| field.eq_ignore_ascii_case(format!("branch {reference}").as_bytes()))
        {
            return Err(conflict("The destination branch is checked out"));
        }
        // Publish once. The zero expected OID prevents replacing any existing branch.
        let zero = "0".repeat(result.len());
        if self
            .command(
                root,
                &["update-ref", "--no-deref", &reference, result, &zero],
            )
            .await
            .is_err()
        {
            let current = self
                .command(root, &["rev-parse", "--verify", &reference])
                .await?;
            if oid_output(&current)? != result {
                return Err(conflict("The destination ref moved"));
            }
        }
        Ok(reference)
    }

    pub async fn changed_paths(
        &self,
        root: &Path,
        base: &str,
        head: &str,
    ) -> Result<Vec<String>, AppError> {
        if !valid_oid(base) || !valid_oid(head) {
            return Err(conflict("Invalid diff commit ID"));
        }
        let bytes = self
            .command(
                root,
                &[
                    "diff",
                    "--name-only",
                    "--no-renames",
                    "--no-ext-diff",
                    "--no-textconv",
                    "-z",
                    base,
                    head,
                    "--",
                ],
            )
            .await?;
        bytes
            .split(|byte| *byte == 0)
            .filter(|item| !item.is_empty())
            .map(|item| {
                std::str::from_utf8(item)
                    .map(str::to_owned)
                    .map_err(|_| conflict("Unsupported output path"))
            })
            .collect()
    }

    pub async fn verify_scope(
        &self,
        root: &Path,
        base: &str,
        head: &str,
        paths: Option<&[String]>,
    ) -> Result<(), AppError> {
        if let Some(paths) = paths {
            check_scope(root, paths)?;
            let scope: std::collections::BTreeSet<_> =
                paths.iter().map(String::as_str).collect();
            if self
                .changed_paths(root, base, head)
                .await?
                .iter()
                .any(|file| !scope.contains(file.as_str()))
            {
                return Err(AppError::new(
                    ErrorCode::SandboxViolation,
                    "Node changed files outside the approved write scope",
                ));
            }
        }
        Ok(())
    }

    pub async fn file_at(
        &self,
        root: &Path,
        commit: &str,
        path: &str,
    ) -> Result<Option<Vec<u8>>, AppError> {
        if !valid_oid(commit) || !safe_path(root, path) {
            return Err(conflict("Invalid workspace file path"));
        }
        let entry = self
            .command(
                root,
                &["--literal-pathspecs", "ls-tree", "-z", commit, "--", path],
            )
            .await?;
        if entry.is_empty() {
            return Ok(None);
        }
        if !entry.starts_with(b"100644 blob ") && !entry.starts_with(b"100755 blob ") {
            return Err(conflict("Workspace output is not a regular file"));
        }
        let object = format!("{commit}:{path}");
        let size = self.command(root, &["cat-file", "-s", &object]).await?;
        let size = std::str::from_utf8(&size)
            .ok()
            .and_then(|text| text.trim().parse::<usize>().ok())
            .filter(|size| *size <= 2 * 1024 * 1024)
            .ok_or_else(|| conflict("Workspace file exceeds the sandbox limit"))?;
        let bytes = self.command(root, &["cat-file", "blob", &object]).await?;
        if bytes.len() != size {
            return Err(conflict("Workspace blob size changed"));
        }
        Ok(Some(bytes))
    }

    async fn diff_preview(
        &self,
        root: &Path,
        base: &str,
        head: &str,
        kind: &str,
    ) -> Result<String, AppError> {
        let bytes = self.diff_bytes(root, base, head, kind).await?;
        let preview = 8 * 1024 * 1024;
        let mut text = String::from_utf8_lossy(&bytes[..bytes.len().min(preview)]).into_owned();
        if bytes.len() > preview {
            text.push_str("\n[Git diff preview truncated at 8 MiB]\n");
        }
        Ok(text)
    }

    async fn diff_bytes(
        &self,
        root: &Path,
        base: &str,
        head: &str,
        kind: &str,
    ) -> Result<Vec<u8>, AppError> {
        self.command(
            root,
            &[
                "diff",
                kind,
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "--no-renames",
                base,
                head,
                "--",
            ],
        )
        .await
    }
}

pub fn conflict(message: &'static str) -> AppError {
    AppError::new(ErrorCode::MergeConflict, message)
}

fn path_str(path: &Path) -> Result<&str, AppError> {
    path.to_str()
        .ok_or_else(|| conflict("Git workspace path must be UTF-8"))
}

fn oid_output(output: &[u8]) -> Result<String, AppError> {
    let value = std::str::from_utf8(output).unwrap_or_default().trim();
    if !valid_oid(value) {
        return Err(conflict("Invalid Git commit ID"));
    }
    Ok(value.to_owned())
}

pub fn result_ref(span_id: &str) -> String {
    format!("refs/heads/arrangement/remote/{span_id}")
}

fn safe_path(root: &Path, path: &str) -> bool {
    path.len() <= 4096
        && path.split('/').all(|part| {
            let stem = part.split('.').next().unwrap_or(part).to_ascii_uppercase();
            !part.is_empty()
                && !part.ends_with([' ', '.'])
                && !part
                    .bytes()
                    .any(|ch| ch < 32 || b"<>:\"\\|?*".contains(&ch))
                && !part.eq_ignore_ascii_case(".git")
                && !stem.starts_with("GIT~")
                && !matches!(
                    stem.as_str(),
                    "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
                )
                && !stem
                    .strip_prefix("COM")
                    .or_else(|| stem.strip_prefix("LPT"))
                    .is_some_and(|id| {
                        matches!(
                            id,
                            "0" | "1"
                                | "2"
                                | "3"
                                | "4"
                                | "5"
                                | "6"
                                | "7"
                                | "8"
                                | "9"
                                | "¹"
                                | "²"
                                | "³"
                        )
                    })
        })
        && arr_types::guard::scan_path(path, true, root).is_none()
}

pub fn check_scope(root: &Path, paths: &[String]) -> Result<(), AppError> {
    if paths.len() > 4096 || paths.iter().any(|path| !safe_path(root, path)) {
        return Err(conflict("Invalid node workspace write scope"));
    }
    Ok(())
}
