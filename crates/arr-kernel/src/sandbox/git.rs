use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::TranscriptStream,
    runner::contract::{EnvPlan, ProgramKind},
};

use arr_kernel_api::exec::{ExecServices, ProcessLauncher, SpawnSpec, StdinInput, StdinPlan};
use std::sync::Arc;

pub(super) struct WorktreeGit {
    root: PathBuf,
    program: PathBuf,
    supervisor: Arc<dyn ProcessLauncher>,
}

pub(super) fn git_sha_ok(sha: &str) -> bool {
    matches!(sha.len(), 40 | 64) && sha.bytes().all(|byte| byte.is_ascii_hexdigit())
}

impl WorktreeGit {
    pub(super) async fn open(exec: &ExecServices, root: &Path) -> Result<Self, AppError> {
        let (program, kind) = exec.process()?.resolve_program(Path::new("git"))?;
        if matches!(kind, ProgramKind::Bat | ProgramKind::Cmd) {
            return Err(git_error());
        }
        let git = Self {
            root: root.to_owned(),
            program,
            supervisor: exec.process()?.clone(),
        };
        let top = git.command(&["rev-parse", "--show-toplevel"]).await?;
        let top = std::str::from_utf8(&top)
            .map_err(|_| git_error())?
            .trim_end_matches(['\r', '\n']);
        if dunce::canonicalize(top).ok().as_deref() != Some(root) {
            return Err(git_error());
        }
        Ok(git)
    }

    pub(super) async fn checked_out(&self, reference: &str) -> Result<bool, AppError> {
        let worktrees = self
            .command(&["worktree", "list", "--porcelain", "-z"])
            .await?;
        let branch = format!("branch {reference}");
        Ok(worktrees
            .split(|byte| *byte == 0)
            .any(|field| field.eq_ignore_ascii_case(branch.as_bytes())))
    }

    pub(super) async fn command(&self, args: &[&str]) -> Result<Vec<u8>, AppError> {
        self.capture(args, Some(8 * 1024 * 1024), None, false).await
    }

    pub(super) async fn command_full(&self, args: &[&str]) -> Result<Vec<u8>, AppError> {
        self.capture(args, None, None, false).await
    }

    pub(super) async fn command_strict(&self, args: &[&str]) -> Result<Vec<u8>, AppError> {
        self.capture(args, None, None, true).await
    }

    pub(super) async fn update_refs(&self, input: Vec<u8>) -> Result<(), AppError> {
        self.capture(&["update-ref", "--stdin"], None, Some(input), false)
            .await?;
        Ok(())
    }

    async fn capture(
        &self,
        args: &[&str],
        limit: Option<usize>,
        input: Option<Vec<u8>>,
        strict: bool,
    ) -> Result<Vec<u8>, AppError> {
        let remove = std::env::vars_os()
            .filter_map(|(name, _)| name.into_string().ok())
            .filter(|name| name.to_ascii_uppercase().starts_with("GIT_"))
            .collect();
        let mut env = EnvPlan {
            inherit: true,
            remove,
            set: Default::default(),
        };
        env.set.insert("GIT_OPTIONAL_LOCKS".into(), "0".into());
        env.set.insert("GIT_NO_REPLACE_OBJECTS".into(), "1".into());
        let mut spec = SpawnSpec::new(self.program.clone(), self.root.clone(), env);
        let hooks = if cfg!(windows) {
            "core.hooksPath=NUL"
        } else {
            "core.hooksPath=/dev/null"
        };
        let mut config = vec!["-c", hooks];
        if cfg!(windows) {
            config.extend(["-c", "core.longpaths=true"]);
        }
        spec.args = config
            .into_iter()
            .chain(args.iter().copied())
            .map(Into::into)
            .collect();
        spec.timeout = Duration::from_secs(30);
        if let Some(input) = input {
            spec.stdin = StdinPlan::WriteAndClose(StdinInput::Bytes(input));
        }
        let mut child = self.supervisor.spawn(spec).await?;
        let result = async {
            let mut lines = child.lines().ok_or_else(git_error)?;
            let mut stdout = Vec::new();
            let mut stderr = false;
            while let Some(line) = lines.recv().await {
                let line = line?;
                if line.stream == TranscriptStream::Stdout {
                    if limit
                        .is_some_and(|limit| stdout.len().saturating_add(line.bytes.len()) > limit)
                    {
                        return Err(git_error());
                    }
                    stdout.extend(line.bytes);
                } else if line.stream == TranscriptStream::Stderr && !line.bytes.is_empty() {
                    stderr = true;
                }
            }
            Ok((stdout, stderr, child.wait().await?))
        }
        .await;
        match result {
            Ok((stdout, stderr, exit)) if exit.code == Some(0) && !(strict && stderr) => Ok(stdout),
            Ok(_) => Err(git_error()),
            Err(error) => {
                child
                    .kill_tree()
                    .await
                    .map_err(arr_kernel_api::exec::unconfirmed_tree)?;
                Err(error)
            }
        }
    }
}

fn git_error() -> AppError {
    AppError::new(
        ErrorCode::SandboxViolation,
        "Git could not verify the project worktree",
    )
}
