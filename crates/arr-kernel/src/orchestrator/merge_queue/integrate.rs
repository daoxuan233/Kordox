use arr_kernel_api::AppError;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

use super::checkout::{git_error, oid, Git};

#[derive(Debug, PartialEq, Eq)]
pub(super) enum IntegrationOutcome {
    Integrated(String),
    Conflicted(String),
    Unsupported,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Method {
    Native,
    Apply,
}

pub(super) async fn probe(git: &Git, p: &str) -> Result<Method, AppError> {
    oid(p.as_bytes(), git.width)?;
    let version = git.run(&["--version"]).await?;
    tracing::debug!(git_version=%String::from_utf8_lossy(&version).trim(),"Probing merge-tree");
    let help = git.raw(&["merge-tree", "-h"], None).await?;
    if !matches!(help.code, 0 | 129) {
        return Err(git_error());
    }
    // Newer Git prints negatable options as --[no-]merge-base.
    let help =
        String::from_utf8_lossy(&[help.stdout, help.stderr].concat()).replace("--[no-]", "--");
    if !help.contains("--write-tree") || !help.contains("--merge-base") {
        return Ok(Method::Apply);
    }
    // Known-good P in an otherwise empty managed repository, never a production merge.
    let tree = git.object(&["rev-parse", &format!("{p}^{{tree}}")]).await?;
    let result = merge_tree(git, p, p, p).await?;
    Ok(
        if result.code == 0 && result.stdout.starts_with(format!("{tree}\0").as_bytes()) {
            Method::Native
        } else {
            Method::Apply
        },
    )
}

async fn merge_tree(
    git: &Git,
    base: &str,
    head: &str,
    harvest: &str,
) -> Result<super::checkout::Output, AppError> {
    git.raw(
        &[
            "merge-tree",
            "--write-tree",
            &format!("--merge-base={base}"),
            "-z",
            head,
            harvest,
        ],
        None,
    )
    .await
}

fn field<'a>(bytes: &mut &'a [u8]) -> Result<&'a [u8], AppError> {
    let n = bytes.iter().position(|b| *b == 0).ok_or_else(git_error)?;
    let value = &bytes[..n];
    *bytes = &bytes[n + 1..];
    Ok(value)
}

#[derive(Default)]
struct Conflicts {
    paths: BTreeSet<Vec<u8>>,
    stages: Vec<Value>,
}

impl Conflicts {
    fn stage(&mut self, record: &[u8], width: usize) -> Result<(), AppError> {
        let tab = record
            .iter()
            .position(|b| *b == b'\t')
            .ok_or_else(git_error)?;
        let path = &record[tab + 1..];
        let mut fields = record[..tab].split(|b| *b == b' ');
        let mode = fields.next().ok_or_else(git_error)?;
        let object = oid(fields.next().ok_or_else(git_error)?, width)?;
        let [stage @ b'1'..=b'3'] = fields.next().ok_or_else(git_error)? else {
            return Err(git_error());
        };
        if path.is_empty()
            || fields.next().is_some()
            || mode.len() != 6
            || !mode.iter().all(|b| matches!(b, b'0'..=b'7'))
        {
            return Err(git_error());
        }
        self.paths.insert(path.to_vec());
        self.stages.push(json!({
            "path": String::from_utf8_lossy(path), "mode": String::from_utf8_lossy(mode),
            "oid": object, "stage": stage-b'0'
        }));
        Ok(())
    }

    fn outcome(self) -> Result<IntegrationOutcome, AppError> {
        if self.paths.is_empty() {
            return Err(git_error());
        }
        let mut summary = json!({"paths":[],"stages":[],"truncated":false});
        let mut budget = 16384 - summary.to_string().len();
        for (key, values) in [
            (
                "paths",
                self.paths
                    .into_iter()
                    .map(|p| json!(String::from_utf8_lossy(&p)))
                    .collect::<Vec<_>>(),
            ),
            ("stages", self.stages),
        ] {
            for value in values {
                let cost = value.to_string().len() + 1;
                if cost > budget {
                    summary["truncated"] = json!(true);
                    break;
                }
                budget -= cost;
                summary[key]
                    .as_array_mut()
                    .ok_or_else(git_error)?
                    .push(value);
            }
        }
        Ok(IntegrationOutcome::Conflicted(summary.to_string()))
    }
}

fn conflict(mut bytes: &[u8], width: usize) -> Result<IntegrationOutcome, AppError> {
    let mut conflicts = Conflicts::default();
    loop {
        let record = field(&mut bytes)?;
        if record.is_empty() {
            break;
        }
        conflicts.stage(record, width)?;
    }
    while !bytes.is_empty() {
        let count = std::str::from_utf8(field(&mut bytes)?)
            .map_err(|_| git_error())?
            .parse::<usize>()
            .map_err(|_| git_error())?;
        let mut paths = Vec::new();
        for _ in 0..count {
            let path = field(&mut bytes)?;
            if path.is_empty() {
                return Err(git_error());
            }
            paths.push(path.to_vec());
        }
        let kind = field(&mut bytes)?;
        let _message = field(&mut bytes)?;
        if kind.is_empty() {
            return Err(git_error());
        }
        // The stable short type is separate from the localized human message.
        if kind != b"Auto-merging" {
            conflicts.paths.extend(paths);
        }
    }
    conflicts.outcome()
}

async fn supported(git: &Git, base: &str, head: &str, harvest: &str) -> Result<bool, AppError> {
    let mut changed = BTreeSet::new();
    for side in [head, harvest] {
        let diff = git
            .run(&[
                "diff-tree",
                "--no-ext-diff",
                "--no-textconv",
                "--no-commit-id",
                "-r",
                "-M",
                "-l0",
                "--name-status",
                "-z",
                base,
                side,
                "--",
            ])
            .await?;
        let mut rest = &diff[..];
        while !rest.is_empty() {
            if !matches!(field(&mut rest)?, b"A" | b"D" | b"M") {
                return Ok(false);
            }
            changed.insert(field(&mut rest)?.to_vec());
        }
    }
    // Check all three trees, including cross-side file/directory collisions,
    // attributes removed by one side, and gitlinks hidden under a subtree.
    let mut kinds = BTreeMap::new();
    for rev in [base, head, harvest] {
        let mut attributes = false;
        let tree = git.run(&["ls-tree", "-r", "-t", "-z", rev]).await?;
        let mut rest = &tree[..];
        while !rest.is_empty() {
            let item = field(&mut rest)?;
            let tab = item
                .iter()
                .position(|b| *b == b'\t')
                .ok_or_else(git_error)?;
            let path = &item[tab + 1..];
            let directory = match item.get(..6) {
                Some(b"040000") => true,
                Some(b"100644" | b"100755") => false,
                _ => return Ok(false),
            };
            if kinds
                .insert(path.to_vec(), directory)
                .is_some_and(|old| old != directory)
            {
                return Ok(false);
            }
            if !directory && path.rsplit(|b| *b == b'/').next() == Some(b".gitattributes") {
                attributes = true;
            }
        }
        if attributes && !changed.is_empty() {
            // Let Git apply nested patterns, macros and overrides to the actual changed paths.
            git.run(&["read-tree", rev]).await?;
            let mut paths = Vec::new();
            for path in &changed {
                paths.extend_from_slice(path);
                paths.push(0);
            }
            let attrs = git
                .raw(
                    &["check-attr", "--cached", "--stdin", "-z", "merge", "filter"],
                    Some(paths),
                )
                .await?
                .success()?;
            let mut rest = attrs.as_slice();
            for path in &changed {
                for name in [b"merge".as_slice(), b"filter"] {
                    if field(&mut rest)? != path || field(&mut rest)? != name {
                        return Err(git_error());
                    }
                    if field(&mut rest)? != b"unspecified" {
                        return Ok(false);
                    }
                }
            }
            if !rest.is_empty() {
                return Err(git_error());
            }
        }
    }
    Ok(true)
}

enum Tree {
    Clean(String),
    Reject(IntegrationOutcome),
}

async fn apply(git: &Git, base: &str, head: &str, harvest: &str) -> Result<Tree, AppError> {
    if !supported(git, base, head, harvest).await? {
        return Ok(Tree::Reject(IntegrationOutcome::Unsupported));
    }
    let patch = git
        .run(&[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--binary",
            "--full-index",
            "--no-renames",
            base,
            harvest,
            "--",
        ])
        .await?;
    if patch.is_empty() {
        return Ok(Tree::Clean(
            git.object(&["rev-parse", &format!("{head}^{{tree}}")])
                .await?,
        ));
    }
    git.checkout(head).await?;
    let result = git
        .raw(
            &["apply", "--3way", "--whitespace=nowarn", "-"],
            Some(patch),
        )
        .await?;
    let unmerged = git.run(&["ls-files", "-u", "-z"]).await?;
    if result.code != 0 && !unmerged.is_empty() {
        let mut conflicts = Conflicts::default();
        let mut rest = &unmerged[..];
        while !rest.is_empty() {
            conflicts.stage(field(&mut rest)?, git.width)?;
        }
        return Ok(Tree::Reject(conflicts.outcome()?));
    }
    if result.code != 0 || !unmerged.is_empty() {
        return Err(git_error());
    }
    Ok(Tree::Clean(git.object(&["write-tree"]).await?))
}

pub(super) async fn integrate(
    git: &Git,
    method: Method,
    base: &str,
    head: &str,
    harvest: &str,
) -> Result<IntegrationOutcome, AppError> {
    for id in [base, head, harvest] {
        oid(id.as_bytes(), git.width)?;
    }
    let tree = match method {
        Method::Native => {
            let result = merge_tree(git, base, head, harvest).await?;
            let mut bytes = &result.stdout[..];
            let tree = oid(field(&mut bytes)?, git.width)?;
            match result.code {
                0 if bytes.is_empty() => tree.to_owned(),
                1 => return conflict(bytes, git.width),
                _ => return Err(git_error()),
            }
        }
        Method::Apply => {
            let result = apply(git, base, head, harvest).await;
            git.fresh().await?;
            match result? {
                Tree::Clean(tree) => tree,
                Tree::Reject(outcome) => return Ok(outcome),
            }
        }
    };
    if git.run(&["cat-file", "-t", &tree]).await? != b"tree\n" {
        return Err(git_error());
    }
    // Even two replays within one Git timestamp tick need separate verification keys.
    let message = format!("Queue integration {}", crate::ids::new_id());
    let commit = git
        .object(&["commit-tree", &tree, "-p", head, "-m", &message])
        .await?;
    Ok(IntegrationOutcome::Integrated(commit))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn structural_conflict_without_stages_and_malformed_records() -> Result<(), AppError> {
        let raw = b"\0\x31\0name with\nnewline\0CONFLICT (directory rename)\0localized text\0";
        let IntegrationOutcome::Conflicted(summary) = conflict(raw, 40)? else {
            return Err(git_error());
        };
        assert_eq!(
            serde_json::from_str::<Value>(&summary).ok(),
            Some(json!({"paths":["name with\nnewline"],"stages":[],"truncated":false}))
        );
        assert!(conflict(&raw[..raw.len() - 1], 40).is_err());
        assert!(conflict(b"\0", 40).is_err());
        assert!(conflict(b"100644 bad 1\tname\0\0", 40).is_err());
        Ok(())
    }

    #[test]
    fn conflict_json_budget_counts_escaped_bytes() -> Result<(), AppError> {
        let mut conflicts = Conflicts::default();
        for i in 0..500 {
            conflicts
                .paths
                .insert(format!("{i}{}", "\n".repeat(100)).into_bytes());
        }
        let IntegrationOutcome::Conflicted(summary) = conflicts.outcome()? else {
            return Err(git_error());
        };
        assert!(summary.len() <= 16384);
        assert!(serde_json::from_str::<Value>(&summary).is_ok_and(|v| v["truncated"] == true));
        Ok(())
    }
}
