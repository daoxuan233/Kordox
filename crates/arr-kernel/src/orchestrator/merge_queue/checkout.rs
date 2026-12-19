use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use arr_kernel_api::{
    exec::{ExecServices, ProcessLauncher, SpawnSpec, StdinInput, StdinPlan},
    AppError,
};
use arr_types::{
    runner::contract::{EnvPlan, ProgramKind},
    types::TranscriptStream,
};

use super::{
    invalid,
    model::{Queue, WINDOW_LIMIT},
};
use crate::paths::{plain_path, within};

pub(super) fn git_error() -> AppError {
    invalid("Merge queue Git operation failed")
}

pub(super) fn oid(bytes: &[u8], width: usize) -> Result<&str, AppError> {
    if !matches!(width, 40 | 64) || bytes.len() != width || !bytes.iter().all(u8::is_ascii_hexdigit)
    {
        return Err(git_error());
    }
    std::str::from_utf8(bytes).map_err(|_| git_error())
}

fn line(bytes: &[u8]) -> Result<&str, AppError> {
    Ok(std::str::from_utf8(bytes)
        .map_err(|_| git_error())?
        .trim_end_matches(['\r', '\n']))
}

pub(super) struct Output {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

impl Output {
    pub fn success(self) -> Result<Vec<u8>, AppError> {
        if self.code != 0 {
            return Err(git_error());
        }
        Ok(self.stdout)
    }
}

/// A private Git directory and index, never a linked worktree. Only plumbing
/// sees the project's object store. No alternates or gitdir link are left for checks.
pub(crate) struct Git {
    process: Arc<dyn ProcessLauncher>,
    program: PathBuf,
    target: PathBuf,
    root: PathBuf,
    path: PathBuf,
    common: String,
    pub width: usize,
}

impl Git {
    pub async fn open(exec: &ExecServices, data: &Path, queue: &Queue) -> Result<Self, AppError> {
        let (program, kind) = exec.process()?.resolve_program(Path::new("git"))?;
        if matches!(kind, ProgramKind::Bat | ProgramKind::Cmd)
            || queue.id.is_empty()
            || !queue
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(git_error());
        }
        let data = dunce::canonicalize(data).map_err(|_| git_error())?;
        let target = dunce::canonicalize(&queue.path).map_err(|_| git_error())?;
        let mut root = data.clone();
        for part in ["queues", &queue.id] {
            root.push(part);
            if !root.exists() {
                fs::create_dir(&root).map_err(|_| git_error())?;
            }
            if !plain_path(&root) || !root.is_dir() {
                return Err(git_error());
            }
        }
        let path = root.join("checkout");
        if within(&target, &root) || within(&root, &target) {
            return Err(git_error());
        }
        let mut git = Self {
            process: exec.process()?.clone(),
            program,
            target,
            root,
            path,
            common: String::new(),
            width: queue.base.len(),
        };
        let info = git
            .invoke(
                &git.target,
                &[
                    "rev-parse",
                    "--path-format=absolute",
                    "--show-toplevel",
                    "--git-common-dir",
                    "--show-object-format",
                ],
                None,
                false,
            )
            .await?
            .success()?;
        let mut lines = line(&info)?.lines();
        if dunce::canonicalize(lines.next().ok_or_else(git_error)?).map_err(|_| git_error())?
            != git.target
        {
            return Err(git_error());
        }
        git.common = lines.next().ok_or_else(git_error)?.to_owned();
        git.width = match lines.next() {
            Some("sha1") => 40,
            Some("sha256") => 64,
            _ => return Err(git_error()),
        };
        if !Path::new(&git.common).is_absolute() || lines.next().is_some() {
            return Err(git_error());
        }
        Ok(git)
    }

    pub async fn target_head(&self) -> Result<String, AppError> {
        let bytes = self
            .invoke(
                &self.target,
                &["rev-parse", "--verify", "HEAD^{commit}"],
                None,
                false,
            )
            .await?
            .success()?;
        Ok(oid(line(&bytes)?.as_bytes(), self.width)?.to_owned())
    }

    async fn invoke(
        &self,
        cwd: &Path,
        args: &[&str],
        input: Option<Vec<u8>>,
        objects: bool,
    ) -> Result<Output, AppError> {
        let mut env = EnvPlan {
            inherit: true,
            remove: std::env::vars_os()
                .filter_map(|(name, _)| name.into_string().ok())
                .filter(|name| name.to_ascii_uppercase().starts_with("GIT_"))
                .collect(),
            set: Default::default(),
        };
        let null = if cfg!(windows) { "NUL" } else { "/dev/null" };
        for (key, value) in [
            ("GIT_OPTIONAL_LOCKS", "0"),
            ("GIT_NO_REPLACE_OBJECTS", "1"),
            ("GIT_CONFIG_NOSYSTEM", "1"),
            ("GIT_CONFIG_GLOBAL", null),
            ("GIT_ATTR_NOSYSTEM", "1"),
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GIT_NO_LAZY_FETCH", "1"),
        ] {
            env.set.insert(key.into(), value.into());
        }
        if objects {
            env.set.insert(
                "GIT_OBJECT_DIRECTORY".into(),
                format!("{}/objects", self.common),
            );
        }
        let mut spec = SpawnSpec::new(self.program.clone(), cwd.to_owned(), env);
        spec.args = [
            "-c",
            &format!("core.hooksPath={null}"),
            "-c",
            "core.autocrlf=false",
            "-c",
            "core.longpaths=true",
            "-c",
            "user.name=Kordox",
            "-c",
            "user.email=queue@localhost",
        ]
        .into_iter()
        .chain(args.iter().copied())
        .map(Into::into)
        .collect();
        spec.timeout = Duration::from_secs(60);
        spec.raw_output = true;
        if let Some(input) = input {
            spec.stdin = StdinPlan::WriteAndClose(StdinInput::Bytes(input));
        }
        let mut child = self.process.spawn(spec).await?;
        let result = async {
            let mut lines = child.lines().ok_or_else(git_error)?;
            let mut stdout = Vec::new();
            let mut stderr = Vec::new();
            while let Some(line) = lines.recv().await {
                let line = line?;
                let output = match line.stream {
                    TranscriptStream::Stdout => &mut stdout,
                    TranscriptStream::Stderr => &mut stderr,
                    TranscriptStream::Meta => continue,
                };
                if output.len().saturating_add(line.bytes.len()) > 128 * 1024 * 1024 {
                    return Err(git_error());
                }
                output.extend(line.bytes);
            }
            let code = child.wait().await?.code.ok_or_else(git_error)?;
            Ok(Output {
                code,
                stdout,
                stderr,
            })
        }
        .await;
        if result.is_err() {
            child
                .kill_tree()
                .await
                .map_err(arr_kernel_api::exec::unconfirmed_tree)?;
        }
        result
    }

    pub(super) async fn raw(
        &self,
        args: &[&str],
        input: Option<Vec<u8>>,
    ) -> Result<Output, AppError> {
        self.invoke(&self.path, args, input, true).await
    }
    pub async fn run(&self, args: &[&str]) -> Result<Vec<u8>, AppError> {
        self.raw(args, None).await?.success()
    }
    pub async fn object(&self, args: &[&str]) -> Result<String, AppError> {
        Ok(oid(line(&self.run(args).await?)?.as_bytes(), self.width)?.to_owned())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn discard(&self) -> Result<(), AppError> {
        if !plain_path(&self.root)
            || dunce::canonicalize(&self.root).ok().as_ref() != Some(&self.root)
        {
            return Err(git_error());
        }
        match fs::symlink_metadata(&self.path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Ok(meta) if meta.is_dir() && plain_path(&self.path) => {
                fs::remove_dir_all(&self.path).map_err(|_| git_error())
            }
            _ => Err(git_error()),
        }
    }

    pub async fn fresh(&self) -> Result<(), AppError> {
        self.discard()?;
        fs::create_dir(&self.path).map_err(|_| git_error())?;
        let format = if self.width == 64 {
            "--object-format=sha256"
        } else {
            "--object-format=sha1"
        };
        self.invoke(
            &self.path,
            &["init", "-q", "--template=", format],
            None,
            false,
        )
        .await?
        .success()?;
        Ok(())
    }

    pub async fn checkout(&self, commit: &str) -> Result<(), AppError> {
        oid(commit.as_bytes(), self.width)?;
        self.fresh().await?;
        self.run(&["checkout", "--detach", "-q", commit, "--"])
            .await?;
        if self.object(&["rev-parse", "HEAD"]).await? != commit
            || !self.run(&["status", "--porcelain", "-z"]).await?.is_empty()
        {
            return Err(git_error());
        }
        Ok(())
    }

    /// SQLite is authoritative after a crash. Repair the whole namespace atomically.
    pub async fn sync_refs(&self, q: &Queue) -> Result<(), AppError> {
        let mut commands = String::new();
        let mut set = |name: &str, value: Option<&str>| -> Result<(), AppError> {
            let reference = format!("refs/kordox/queue/{}/{name}", q.id);
            if let Some(id) = value {
                oid(id.as_bytes(), self.width)?;
                commands.push_str(&format!("update {reference} {id}\n"));
            } else {
                commands.push_str(&format!("delete {reference}\n"));
            }
            Ok(())
        };
        set("head", q.head.as_deref())?;
        set("green", q.window.anchor_green.as_deref())?;
        set("verified", q.verified.as_deref())?;
        let chain = q.chain();
        for i in 0..WINDOW_LIMIT {
            set(
                &format!("e{}", i + 1),
                chain.get(i).and_then(|e| e.commit.as_deref()),
            )?;
        }
        self.invoke(
            &self.root,
            &[
                &format!("--git-dir={}", self.common),
                "update-ref",
                "--no-deref",
                "--stdin",
            ],
            Some(commands.into_bytes()),
            false,
        )
        .await?
        .success()?;
        Ok(())
    }
}
