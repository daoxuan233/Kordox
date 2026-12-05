use arr_cnp::{
    error::{AppError, ErrorCode},
    node::{WorkspaceDiff, MAX_BUNDLE_BYTES},
};
use arr_cnp::{execution::EnvPlan, types::TranscriptStream};
use arr_drivers::runner::supervisor::{ProcessSupervisor, SpawnSpec};
use std::{path::Path, time::Duration};

pub fn valid_oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64)
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn conflict(message: &'static str) -> AppError {
    AppError::new(ErrorCode::MergeConflict, message)
}

async fn git(root: &Path, args: &[&str]) -> Result<Vec<u8>, AppError> {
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
        ]
        .into_iter()
        .map(|(key, value)| (key.into(), value.into()))
        .collect(),
    };
    let mut spec = SpawnSpec::new("git".into(), root.into(), env);
    spec.args = [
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
    spec.timeout = Duration::from_secs(60);
    let mut child = ProcessSupervisor::new()?.spawn(spec).await?;
    let mut lines = child
        .lines()
        .ok_or_else(|| conflict("Could not read Git output"))?;
    let mut stdout = Vec::new();
    while let Some(line) = lines.recv().await {
        let line = line?;
        if line.stream == TranscriptStream::Stdout {
            if stdout.len().saturating_add(line.bytes.len()) > 16 * 1024 * 1024 {
                drop(lines);
                child.kill_tree().await?;
                return Err(conflict("Git output exceeds the transfer limit"));
            }
            stdout.extend(line.bytes);
        }
    }
    if child.wait().await?.code != Some(0) {
        return Err(conflict("Git rejected the workspace operation"));
    }
    Ok(stdout)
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

pub async fn head(root: &Path) -> Result<String, AppError> {
    oid_output(&git(root, &["rev-parse", "--verify", "HEAD^{commit}"]).await?)
}

pub async fn bundle(root: &Path, path: &Path, base: Option<&str>) -> Result<String, AppError> {
    let oid = head(root).await?;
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
    git(root, &args).await?;
    if advertised_head(root, path).await? != oid {
        return Err(conflict("Git HEAD changed during bundle creation"));
    }
    if tokio::fs::metadata(path)
        .await
        .map_err(crate::io_error("Could not read Git bundle"))?
        .len()
        > MAX_BUNDLE_BYTES
    {
        return Err(conflict("Git bundle exceeds the transfer limit"));
    }
    Ok(oid)
}

async fn advertised_head(root: &Path, path: &Path) -> Result<String, AppError> {
    let heads = git(root, &["bundle", "list-heads", path_str(path)?]).await?;
    let text = std::str::from_utf8(&heads).unwrap_or_default().trim_end();
    let Some((oid, "HEAD")) = text.split_once(' ') else {
        return Err(conflict("Bundle must advertise a single HEAD"));
    };
    oid_output(oid.as_bytes())
}

pub async fn unbundle(root: &Path, path: &Path, expected: &str) -> Result<(), AppError> {
    if advertised_head(root, path).await? != expected {
        return Err(conflict("Bundle commit did not match the declared ID"));
    }
    git(root, &["bundle", "unbundle", path_str(path)?]).await?;
    git(root, &["cat-file", "-e", &format!("{expected}^{{commit}}")]).await?;
    Ok(())
}

pub async fn checkout_bundle(root: &Path, path: &Path, base: &str) -> Result<(), AppError> {
    if !valid_oid(base) {
        return Err(conflict("Invalid Git base commit"));
    }
    let format = if base.len() == 40 { "sha1" } else { "sha256" };
    git(
        root,
        &["init", "--template=", &format!("--object-format={format}")],
    )
    .await?;
    unbundle(root, path, base).await?;
    verify_tree(root, base).await?;
    git(
        root,
        &["checkout", "--detach", "--no-recurse-submodules", base],
    )
    .await?;
    Ok(())
}

pub async fn verify_tree(root: &Path, oid: &str) -> Result<(), AppError> {
    if !valid_oid(oid) {
        return Err(conflict("Invalid Git tree ID"));
    }
    let tree = git(root, &["ls-tree", "-r", "-z", oid]).await?;
    let mut names = std::collections::BTreeMap::new();
    for record in tree.split(|byte| *byte == 0).filter(|row| !row.is_empty()) {
        let record =
            std::str::from_utf8(record).map_err(|_| conflict("Git paths must be UTF-8"))?;
        let (meta, path) = record
            .split_once('\t')
            .ok_or_else(|| conflict("Invalid Git tree entry"))?;
        if !matches!(meta.split(' ').next(), Some("100644" | "100755")) || !safe_path(root, path) {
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

pub async fn capture(root: &Path, base: &str) -> Result<String, AppError> {
    if head(root).await? != base {
        return Err(conflict("The node changed the workspace base ref"));
    }
    git(root, &["add", "-A", "--", "."]).await?;
    git(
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
    let head = head(root).await?;
    verify_result(root, base, &head).await?;
    Ok(head)
}

pub async fn verify_result(root: &Path, base: &str, head: &str) -> Result<(), AppError> {
    if !valid_oid(base) || !valid_oid(head) {
        return Err(conflict("Invalid result commit ID"));
    }
    let parents = git(root, &["rev-list", "--parents", "-n", "1", head]).await?;
    let parents = std::str::from_utf8(&parents).unwrap_or_default().trim();
    if parents != format!("{head} {base}") {
        return Err(conflict(
            "Node output must be a single commit on the reviewed base",
        ));
    }
    verify_tree(root, head).await
}

pub async fn diff(root: &Path, base: &str, head: &str) -> Result<WorkspaceDiff, AppError> {
    if !valid_oid(base) || !valid_oid(head) {
        return Err(conflict("Invalid diff commit ID"));
    }
    async fn preview(root: &Path, base: &str, head: &str, kind: &str) -> Result<String, AppError> {
        let bytes = git(
            root,
            &[
                "diff",
                kind,
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                base,
                head,
                "--",
            ],
        )
        .await?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err(conflict("Git diff exceeds the review limit"));
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
    Ok(WorkspaceDiff {
        base: base.into(),
        head: head.into(),
        stat: preview(root, base, head, "--stat").await?,
        patch: preview(root, base, head, "--binary").await?,
    })
}

pub fn result_ref(span_id: &str) -> String {
    format!("refs/heads/arrangement/remote/{span_id}")
}

pub async fn publish(
    root: &Path,
    span_id: &str,
    base: &str,
    result: &str,
) -> Result<String, AppError> {
    let span_id = crate::workspace::span_id(span_id)?;
    verify_result(root, base, result).await?;
    let reference = result_ref(&span_id);
    let worktrees = git(root, &["worktree", "list", "--porcelain", "-z"]).await?;
    if worktrees
        .split(|byte| *byte == 0)
        .any(|field| field.eq_ignore_ascii_case(format!("branch {reference}").as_bytes()))
    {
        return Err(conflict("The destination branch is checked out"));
    }
    // Publish once. The zero expected OID prevents replacing any existing branch.
    let zero = "0".repeat(result.len());
    if git(
        root,
        &["update-ref", "--no-deref", &reference, result, &zero],
    )
    .await
    .is_err()
    {
        let current = git(root, &["rev-parse", "--verify", &reference]).await?;
        if oid_output(&current)? != result {
            return Err(conflict("The destination ref moved"));
        }
    }
    Ok(reference)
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
        && arr_drivers::guard::scan_path(path, true, root).is_none()
}

pub fn check_scope(root: &Path, paths: &[String]) -> Result<(), AppError> {
    if paths.len() > 4096 || paths.iter().any(|path| !safe_path(root, path)) {
        return Err(conflict("Invalid node workspace write scope"));
    }
    Ok(())
}

pub async fn changed_paths(root: &Path, base: &str, head: &str) -> Result<Vec<String>, AppError> {
    if !valid_oid(base) || !valid_oid(head) {
        return Err(conflict("Invalid diff commit ID"));
    }
    let bytes = git(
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
    root: &Path,
    base: &str,
    head: &str,
    paths: Option<&[String]>,
) -> Result<(), AppError> {
    if let Some(paths) = paths {
        check_scope(root, paths)?;
        let scope: std::collections::BTreeSet<_> = paths.iter().map(String::as_str).collect();
        if changed_paths(root, base, head)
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

pub async fn file_at(root: &Path, commit: &str, path: &str) -> Result<Option<Vec<u8>>, AppError> {
    if !valid_oid(commit) || !safe_path(root, path) {
        return Err(conflict("Invalid workspace file path"));
    }
    let entry = git(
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
    let size = git(root, &["cat-file", "-s", &object]).await?;
    let size = std::str::from_utf8(&size)
        .ok()
        .and_then(|text| text.trim().parse::<usize>().ok())
        .filter(|size| *size <= 2 * 1024 * 1024)
        .ok_or_else(|| conflict("Workspace file exceeds the sandbox limit"))?;
    let bytes = git(root, &["cat-file", "blob", &object]).await?;
    if bytes.len() != size {
        return Err(conflict("Workspace blob size changed"));
    }
    Ok(Some(bytes))
}
