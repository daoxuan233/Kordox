mod database;
use arr_kernel::{
    clock::now_utc_ms,
    companion::outbox::spawn_outbox_projector,
    kernel::{Kernel, KernelBuilder},
    orchestrator::{events::KernelEventSink, OrchestratorEngine},
    paths::AppPaths,
    runner,
    runs::RunService,
    storage::Storage,
};
use arr_kernel_api::{
    exec::{ExecServices, ProcessLauncher},
    EventBus, EventStream, KernelEvent, KernelModule, TopicPattern,
};
pub use database::{card, TestResult};
use rusqlite::{types::FromSql, Connection};
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};

pub struct Lab {
    pub paths: AppPaths,
    pub sql: Connection,
    pub db: Storage,
    pub repo: PathBuf,
    _dir: tempfile::TempDir,
}

impl Lab {
    pub fn new() -> TestResult<Self> {
        let dir = tempfile::tempdir()?;
        let root = dunce::canonicalize(dir.path())?;
        let repo = root.join("target project");
        std::fs::create_dir(&repo)?;
        let (paths, db, sql) = database::database(&root, &repo)?;
        let lab = Self {
            paths,
            db,
            sql,
            repo,
            _dir: dir,
        };
        lab.git(&["init", "-q", "--template="])?;
        Ok(lab)
    }

    fn input(&self, args: &[&str], input: &[u8]) -> TestResult<String> {
        let mut command = Command::new("git");
        for (key, _) in std::env::vars_os() {
            if key
                .to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("GIT_")
            {
                command.env_remove(key);
            }
        }
        let mut child = command
            .current_dir(&self.repo)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .args([
                "-c",
                "core.autocrlf=false",
                "-c",
                "user.name=fixture",
                "-c",
                "user.email=test@localhost",
            ])
            .args(args)
            .stdout(Stdio::piped())
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        child.stdin.take().ok_or("no git stdin")?.write_all(input)?;
        let output = child.wait_with_output()?;
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(String::from_utf8(output.stdout)?.trim_end().to_owned())
    }

    pub fn git(&self, args: &[&str]) -> TestResult<String> {
        self.input(args, &[])
    }

    // Construct commits in the disposable fixture object store, without a checkout.
    pub fn revision(&self, parent: &str, changes: &[(&str, &[u8])]) -> TestResult<String> {
        self.git(&[
            "read-tree",
            if parent.is_empty() { "--empty" } else { parent },
        ])?;
        for (path, data) in changes {
            if let Some(path) = path.strip_prefix('-') {
                self.git(&["update-index", "--force-remove", "--", path])?;
            } else {
                let (mode, path, object) = if let Some(link) = path.strip_prefix('@') {
                    ("160000", link, parent.to_owned())
                } else {
                    let blob = self.input(&["hash-object", "-w", "--stdin"], data)?;
                    if let Some(exe) = path.strip_prefix('+') {
                        ("100755", exe, blob)
                    } else {
                        ("100644", *path, blob)
                    }
                };
                self.git(&["update-index", "--add", "--cacheinfo", mode, &object, path])?;
            }
        }
        let tree = self.git(&["write-tree"])?;
        let mut args = vec!["commit-tree", &tree, "-m", "fixture"];
        if !parent.is_empty() {
            args.extend(["-p", parent]);
        }
        self.git(&args)
    }
    pub fn target(&self, commit: &str) -> TestResult {
        self.git(&["update-ref", "HEAD", commit])?;
        Ok(())
    }
    pub fn user_state(&self) -> TestResult<Vec<String>> {
        let refs = self.git(&["for-each-ref", "--format=%(refname) %(objectname)"])?;
        let mut state = refs
            .lines()
            .filter(|line| !line.starts_with("refs/kordox/"))
            .map(str::to_owned)
            .collect::<Vec<_>>();
        state.push(self.git(&["reflog", "--format=%H %gs", "HEAD"])?);
        state.push(self.git(&["ls-files", "--stage"])?);
        Ok(state)
    }

    pub fn value<T: FromSql>(&self, sql: &str) -> rusqlite::Result<T> {
        self.sql.query_row(sql, [], |r| r.get(0))
    }
    pub async fn until(&self, condition: &str) -> TestResult {
        let query = format!("SELECT ({condition})");
        for _ in 0..1800 {
            if self.value::<bool>(&query)? {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        Err(format!(
            "Timed out: {query}; entries={:?}",
            self.value::<Option<String>>(
                "SELECT group_concat(task_card_id||':'||state) FROM merge_queue_entries"
            )
        )
        .into())
    }

    pub fn start(
        &self,
        module: Arc<dyn KernelModule>,
        launcher: Option<Arc<dyn ProcessLauncher>>,
    ) -> TestResult<Host> {
        let kernel = KernelBuilder::new(self.db.clone())
            .with_module(module)
            .build()?;
        let mut runs = RunService::new(&self.paths, |_| {}).with_kernel(&kernel);
        if let Some(launcher) = launcher {
            runs = runs.with_verifier_launcher(launcher);
        }
        let runners =
            runner::local_with_exec(ExecServices::from_capabilities(kernel.capabilities()));
        let stream = kernel.events().subscribe(TopicPattern::new("*"));
        let projector =
            spawn_outbox_projector(kernel.events(), self.db.clone(), Arc::new(now_utc_ms));
        let kernel = Arc::new(tokio::sync::Mutex::new(kernel));
        let sink = KernelEventSink::new(tokio::runtime::Handle::current(), {
            let kernel = kernel.clone();
            move |request| {
                let kernel = kernel.clone();
                async move { request.dispatch(kernel.lock().await.events()).await }
            }
        });
        let engine = OrchestratorEngine::new(self.db.clone(), runs, runners)
            .with_kernel_events(sink.clone());
        Ok(Host {
            engine,
            stream,
            projector,
            kernel,
            sink,
        })
    }
}

pub struct Host {
    engine: OrchestratorEngine,
    stream: EventStream,
    projector: tokio::task::JoinHandle<()>,
    kernel: Arc<tokio::sync::Mutex<Kernel>>,
    pub sink: KernelEventSink,
}

impl Host {
    pub async fn stop(self) -> TestResult<Vec<KernelEvent>> {
        let Self {
            engine,
            mut stream,
            projector,
            kernel,
            sink,
        } = self;
        engine.shutdown().await;
        drop(sink);
        drop(kernel);
        // Wait for the real projector to consume even the very last notification.
        tokio::time::timeout(Duration::from_secs(10), projector).await??;
        let mut events = vec![];
        while let Some(event) = stream.recv().await {
            events.push(event.payload);
        }
        Ok(events)
    }
}
