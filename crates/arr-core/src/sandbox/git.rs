use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::TranscriptStream,
    runner::{
        contract::{EnvPlan, ProgramKind},
        supervisor::{resolve_program, ProcessSupervisor, SpawnSpec},
    },
};

pub(super) struct WorktreeGit {
    root: PathBuf,
    program: PathBuf,
    supervisor: ProcessSupervisor,
}

pub(super) fn git_sha_ok(sha: &str) -> bool {
    matches!(sha.len(), 40 | 64) && sha.bytes().all(|byte| byte.is_ascii_hexdigit())
}

impl WorktreeGit {
    pub(super) async fn open(root: &Path) -> Result<Self, AppError> {
        let (program, kind) = resolve_program("git")?;
        if matches!(kind, ProgramKind::Bat | ProgramKind::Cmd) {
            return Err(git_error());
        }
        let git = Self {
            root: root.to_owned(),
            program,
            supervisor: ProcessSupervisor::new()?,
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
        let remove = std::env::vars_os()
            .filter_map(|(name, _)| name.into_string().ok())
            .filter(|name| name.to_ascii_uppercase().starts_with("GIT_"))
            .collect();
        let env = EnvPlan {
            inherit: true,
            remove,
            set: Default::default(),
        };
        let mut spec = SpawnSpec::new(self.program.clone(), self.root.clone(), env);
        let hooks = if cfg!(windows) {
            "core.hooksPath=NUL"
        } else {
            "core.hooksPath=/dev/null"
        };
        spec.args = ["-c", hooks]
            .into_iter()
            .chain(args.iter().copied())
            .map(Into::into)
            .collect();
        spec.timeout = Duration::from_secs(30);
        let mut child = self.supervisor.spawn(spec).await?;
        let mut lines = child.lines().ok_or_else(git_error)?;
        let mut stdout = Vec::new();
        while let Some(line) = lines.recv().await {
            let line = line?;
            if line.stream == TranscriptStream::Stdout {
                if stdout.len().saturating_add(line.bytes.len()) > 8 * 1024 * 1024 {
                    return Err(git_error());
                }
                stdout.extend(line.bytes);
            }
        }
        if child.wait().await?.code != Some(0) {
            return Err(git_error());
        }
        Ok(stdout)
    }
}

fn git_error() -> AppError {
    AppError::new(
        ErrorCode::SandboxViolation,
        "Git could not verify the project worktree",
    )
}
