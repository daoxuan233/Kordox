use std::{ffi::OsString, path::Path, time::Duration};

use arr_cnp::{error::AppError, execution::EnvPlan, node::WorkspaceDiff, types::TranscriptStream};
use arr_drivers::runner::supervisor::{ProcessSupervisor, SpawnSpec};
use arr_node_wire::git::{self, Git, GitRunner};

pub use git::{check_scope, conflict, result_ref, valid_oid};

struct SupervisedGit;

pub(crate) fn capture_git() -> Git<impl GitRunner> {
    NODE_GIT
}

impl GitRunner for SupervisedGit {
    async fn run(
        &self,
        root: &Path,
        args: Vec<OsString>,
        env: EnvPlan,
        allow_difference: bool,
    ) -> Result<Vec<u8>, AppError> {
        let mut spec = SpawnSpec::new("git".into(), root.into(), env);
        spec.args = args;
        spec.timeout = Duration::from_secs(60);
        spec.raw_output = true;
        let mut child = ProcessSupervisor::new()?.spawn(spec).await?;
        let mut lines = child
            .lines()
            .ok_or_else(|| git::conflict("Could not read Git output"))?;
        let mut stdout = Vec::new();
        while let Some(line) = lines.recv().await {
            let line = line?;
            if line.stream == TranscriptStream::Stdout {
                if stdout.len().saturating_add(line.bytes.len()) > git::MAX_GIT_OUTPUT_BYTES {
                    drop(lines);
                    child.kill_tree().await?;
                    return Err(git::conflict("Git output exceeds the transfer limit"));
                }
                stdout.extend(line.bytes);
            }
        }
        let exit = child.wait().await?.code;
        if !(exit == Some(0) || (allow_difference && exit == Some(1))) {
            return Err(git::conflict("Git rejected the workspace operation"));
        }
        Ok(stdout)
    }
}

const NODE_GIT: Git<SupervisedGit> = Git(SupervisedGit);

macro_rules! supervised_git_ops {
    ($(fn $name:ident($($arg:ident: $ty:ty),*) -> $out:ty;)*) => {
        $(
            pub async fn $name($($arg: $ty),*) -> Result<$out, AppError> {
                NODE_GIT.$name($($arg),*).await
            }
        )*
    };
}

supervised_git_ops! {
    fn head(root: &Path) -> String;
    fn unbundle(root: &Path, path: &Path, expected: &str) -> ();
    fn checkout_bundle(root: &Path, path: &Path, base: &str) -> ();
    fn verify_tree(root: &Path, oid: &str) -> ();
    fn verify_result(root: &Path, base: &str, head: &str) -> ();
    fn diff(root: &Path, base: &str, head: &str) -> WorkspaceDiff;
    fn publish(root: &Path, span_id: &str, base: &str, result: &str) -> String;
    fn changed_paths(root: &Path, base: &str, head: &str) -> Vec<String>;
    fn file_at(root: &Path, commit: &str, path: &str) -> Option<Vec<u8>>;
}

pub(crate) async fn bundle(root: &Path, path: &Path) -> Result<String, AppError> {
    NODE_GIT.bundle(root, path, None).await
}
