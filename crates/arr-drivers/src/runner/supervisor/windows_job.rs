use crate::error::AppError;
use std::{
    ffi::{OsStr, OsString},
    fs::{File, OpenOptions},
    io::{self, PipeReader, PipeWriter, Read, Write},
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::Path,
    time::Duration,
};
use tokio::process::{Child, Command};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub(super) const LAUNCH_FAILED: i32 = 0xe123_4101_u32 as i32;

pub(super) fn init_app() -> io::Result<()> {
    Ok(())
}

pub(super) struct ProcessTree {
    stop: Option<PipeWriter>,
    cleanup: Option<JobCleanup>,
    pid: u32,
}

struct JobCleanup {
    launch_pins: Vec<File>,
    launcher: tempfile::TempDir,
    receipt: PipeReader,
    frame: String,
    awaiting_zero: bool,
}

pub(super) struct Launcher {
    image: File,
    ready: PipeReader,
    // The launcher duplicates only these three non-inheritable endpoints.
    sources: Sources,
    stop: PipeWriter,
    cleanup: JobCleanup,
}

type Sources = (PipeWriter, PipeWriter, PipeReader);

impl Drop for JobCleanup {
    fn drop(&mut self) {
        if self.awaiting_zero && !self.launch_pins.is_empty() {
            // Also covers a failed thread spawn: dropping the unrun closure
            // must not unlock a possibly live descendant's files.
            std::mem::forget(std::mem::take(&mut self.launch_pins));
            tracing::error!("Retaining launch pins after unconfirmed Windows job cleanup");
        }
    }
}

impl JobCleanup {
    fn confirm(&mut self) -> io::Result<()> {
        // Reading one byte past the frame requires EOF, not just a valid
        // prefix. Never retry a failed read against the remaining suffix.
        let mut bytes = Vec::new();
        (&mut self.receipt)
            .take(self.frame.len() as u64 + 1)
            .read_to_end(&mut bytes)?;
        if bytes != self.frame.as_bytes() {
            return Err(io::Error::other("Windows job cleanup was not confirmed"));
        }
        self.awaiting_zero = false;
        self.launch_pins.clear();
        Ok(())
    }
}

impl Drop for ProcessTree {
    fn drop(&mut self) {
        self.stop.take();
        let Some(mut cleanup) = self.cleanup.take() else {
            return;
        };
        // The runtime may be shutting down and may never poll another task.
        // Closing stop tells the launcher to terminate the job and publish ZERO.
        let result = std::thread::Builder::new()
            .name("arr-job-cleanup".into())
            .spawn(move || {
                if let Err(err) = cleanup.confirm() {
                    tracing::warn!(kind = ?err.kind(), "Windows job shutdown cleanup failed");
                    return;
                }
                // The launcher closes its receipt just before exiting. Its
                // image can still be mapped when TempDir first tries to delete it.
                let image = cleanup.launcher.path().join("job-launcher.exe");
                for _ in 0..50 {
                    match std::fs::remove_file(&image) {
                        Err(err) if matches!(err.raw_os_error(), Some(5 | 32)) => {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        _ => break,
                    }
                }
            });
        if let Err(err) = result {
            tracing::error!(kind = ?err.kind(), "Could not start Windows job cleanup thread");
        }
    }
}

impl ProcessTree {
    fn started(stop: PipeWriter, mut cleanup: JobCleanup) -> Self {
        cleanup.awaiting_zero = true;
        Self {
            stop: Some(stop),
            cleanup: Some(cleanup),
            pid: 0,
        }
    }

    pub(super) fn pid(&self) -> u32 {
        self.pid
    }

    pub(super) async fn terminate(&mut self, child: &mut Child) -> io::Result<()> {
        self.reap(child).await?;
        self.confirm()
    }

    async fn reap(&mut self, child: &mut Child) -> io::Result<()> {
        self.stop.take();
        match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
            Ok(status) => status.map(|_| ()),
            Err(_) => child.kill().await,
        }
    }

    fn confirm(&mut self) -> io::Result<()> {
        self.cleanup
            .take()
            .ok_or_else(|| io::Error::other("Windows job receipt already consumed"))?
            .confirm()
    }
}

pub(super) fn launch(
    program: &Path,
    args: Vec<OsString>,
    batch: bool,
    verifier_argv0: Option<&OsStr>,
    launch_pins: Vec<File>,
) -> io::Result<(Command, Launcher)> {
    let dir = tempfile::Builder::new()
        .prefix("arrangement-job-")
        .tempdir()?;
    let binary = dir.path().join("job-launcher.exe");
    const IMAGE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/job-launcher.exe"));
    File::create_new(&binary)?.write_all(IMAGE)?;
    // Verify under a deny-write/delete sharing mode. Keep the image pinned
    // through spawn so a different temp executable cannot inherit our channel.
    let mut image = OpenOptions::new().read(true).share_mode(1).open(&binary)?;
    let mut bytes = Vec::new();
    (&mut image)
        .take(IMAGE.len() as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes != IMAGE {
        return Err(io::Error::other("Job launcher image changed"));
    }
    let (ready, ready_tx) = io::pipe()?;
    let (receipt, receipt_tx) = io::pipe()?;
    let (stop_rx, stop) = io::pipe()?;
    let mut nonce = [0; 16];
    getrandom::fill(&mut nonce).map_err(|_| io::Error::other("No job session entropy"))?;
    let nonce = format!("{:032x}", u128::from_be_bytes(nonce));
    let mut command = Command::new(binary);
    command
        .creation_flags(CREATE_NO_WINDOW)
        .arg(std::process::id().to_string())
        .arg((ready_tx.as_raw_handle() as usize).to_string())
        .arg((receipt_tx.as_raw_handle() as usize).to_string())
        .arg((stop_rx.as_raw_handle() as usize).to_string())
        .arg(&nonce);
    if batch {
        use std::os::windows::process::CommandExt;
        let system_root = std::env::var_os("SystemRoot")
            .ok_or_else(|| io::Error::other("Windows system directory is unavailable"))?;
        let shell = Path::new(&system_root).join("System32").join("cmd.exe");
        command.arg(shell).args(["/d", "/s", "/c"]);
        let mut line = OsString::from("\"\"");
        line.push(dunce::simplified(program));
        line.push("\"");
        for arg in args {
            line.push(" \"");
            line.push(arg);
            line.push("\"");
        }
        line.push("\"");
        command.as_std_mut().raw_arg(line);
    } else if let Some(argv0) = verifier_argv0 {
        command
            .arg("--verifier-argv0")
            .arg(program)
            .arg(argv0)
            .args(args);
    } else {
        command.arg(program).args(args);
    }
    Ok((
        command,
        Launcher {
            image,
            ready,
            sources: (ready_tx, receipt_tx, stop_rx),
            stop,
            cleanup: JobCleanup {
                launcher: dir,
                launch_pins,
                awaiting_zero: false,
                receipt,
                frame: format!("ZERO:{nonce}"),
            },
        },
    ))
}

pub(super) async fn spawn(
    command: &mut Command,
    launcher: Launcher,
) -> Result<(Child, ProcessTree), AppError> {
    spawn_with_deadline(command, launcher, Duration::from_secs(5)).await
}

struct StartingJob {
    child: Child,
    tree: ProcessTree,
    sources: Sources,
}

impl StartingJob {
    fn confirm(self) -> io::Result<()> {
        let Self {
            mut tree, sources, ..
        } = self;
        // Only now is it safe to retire handles the launcher may duplicate.
        // Our copy of the receipt writer must be closed before reading EOF.
        drop(sources);
        tree.confirm()
    }

    fn reap_blocking(mut self) -> io::Result<()> {
        self.tree.stop.take();
        let start = std::time::Instant::now();
        while self.child.try_wait()?.is_none() {
            if start.elapsed() >= Duration::from_secs(2) {
                self.child.start_kill()?;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        self.confirm()
    }
}

struct StartupGuard {
    job: Option<StartingJob>,
    use_runtime: bool,
}

impl StartupGuard {
    async fn reap(&mut self) -> io::Result<()> {
        let Some(job) = self.job.as_mut() else {
            return Err(io::Error::other("Startup guard is disarmed"));
        };
        job.tree.reap(&mut job.child).await?;
        self.job
            .take()
            .ok_or_else(|| io::Error::other("Startup guard is disarmed"))?
            .confirm()
    }
}

impl Drop for StartupGuard {
    fn drop(&mut self) {
        let Some(mut job) = self.job.take() else {
            return;
        };
        job.tree.stop.take();
        if self.use_runtime {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                // Capture the backup *before* spawning: shutdown may drop the
                // task without polling it, or interrupt its child.wait().
                let mut backup = Self {
                    job: Some(job),
                    use_runtime: false,
                };
                runtime.spawn(async move {
                    if let Err(err) = backup.reap().await {
                        tracing::warn!(kind = ?err.kind(), "Cancelled job startup cleanup failed");
                    }
                });
                return;
            }
        }
        std::thread::spawn(move || {
            if let Err(err) = job.reap_blocking() {
                tracing::warn!(kind = ?err.kind(), "Windows job shutdown cleanup failed");
            }
        });
    }
}

async fn spawn_with_deadline(
    command: &mut Command,
    launcher: Launcher,
    limit: Duration,
) -> Result<(Child, ProcessTree), AppError> {
    let Launcher {
        image,
        mut ready,
        sources,
        stop,
        cleanup,
    } = launcher;
    let child = command
        .spawn()
        .map_err(|e| super::process_error("Could not start job launcher", e))?;
    let mut guard = StartupGuard {
        job: Some(StartingJob {
            child,
            tree: ProcessTree::started(stop, cleanup),
            sources,
        }),
        use_runtime: true,
    };
    drop(image);
    let startup = tokio::task::spawn_blocking(move || {
        let mut pid = [0; 4];
        ready.read_exact(&mut pid).map(|()| u32::from_le_bytes(pid))
    });
    let read = tokio::time::timeout(limit, startup).await;
    if let Ok(Ok(Ok(pid @ 1..))) = read {
        if let Some(StartingJob {
            child, mut tree, ..
        }) = guard.job.take()
        {
            tree.pid = pid;
            return Ok((child, tree));
        }
    }
    // Even a failed ready publication occurs *after* atomic job assignment.
    // Keep source handles valid until duplication is finished or the launcher exits.
    guard.reap().await.map_err(|e| {
        arr_kernel_api::exec::unconfirmed_tree(super::process_error(
            "Job startup cleanup was not confirmed",
            e,
        ))
    })?;
    Err(AppError::new(
        crate::error::ErrorCode::ProcessSpawnFailed,
        "Job launcher did not publish readiness",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;

    #[test]
    fn pending_startup_target() {
        if std::env::var_os("ARR_PENDING_STARTUP_TARGET").is_some() {
            std::thread::sleep(Duration::from_secs(30));
        }
    }

    fn pending_job(path: &Path) -> io::Result<(Command, Launcher)> {
        File::create_new(path)?;
        let pin = OpenOptions::new().read(true).share_mode(1).open(path)?;
        let (mut command, launcher) = launch(
            &std::env::current_exe()?,
            vec!["pending_startup_target".into()],
            false,
            None,
            vec![pin],
        )?;
        command
            .env("ARR_PENDING_STARTUP_TARGET", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        Ok((command, launcher))
    }

    #[test]
    fn detached_started_job_keeps_pins_until_zero_and_eof() -> Result<(), Box<dyn std::error::Error>>
    {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("pinned");
        let (mut command, mut launcher) = pending_job(&path)?;
        let image_dir = launcher.cleanup.launcher.path().to_owned();
        let frame = launcher.cleanup.frame.clone();
        let (receipt, mut forward) = io::pipe()?;
        let mut native = std::mem::replace(&mut launcher.cleanup.receipt, receipt);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let (child, tree) = runtime.block_on(spawn(&mut command, launcher))?;
        assert_ne!(tree.pid(), 0);
        drop(runtime);
        drop(child);
        drop(tree);

        let mut bytes = Vec::new();
        native.read_to_end(&mut bytes)?;
        assert_eq!(bytes, frame.as_bytes());
        let locked = || {
            let write = OpenOptions::new().write(true).open(&path);
            assert!(matches!(write, Err(err) if err.raw_os_error() == Some(32)));
            assert!(image_dir.exists());
        };
        locked();
        forward.write_all(&bytes)?;
        // The real frame alone is not proof that no extra bytes follow.
        std::thread::sleep(Duration::from_millis(50));
        locked();
        drop(forward);
        let start = std::time::Instant::now();
        while image_dir.exists() && start.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(!image_dir.exists());
        std::fs::write(&path, "unlocked")?;
        Ok(())
    }

    #[test]
    fn cancelled_startup_keeps_pins_until_zero_even_at_runtime_shutdown() -> io::Result<()> {
        for shutdown in [false, true] {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("pinned");
            let renamed = dir.path().join("renamed");
            let (mut command, mut launcher) = pending_job(&path)?;

            // Observe the actual native PID but withhold it from the future.
            // Relay the actual ZERO frame only after testing both lock modes.
            let (pending, hold_ready) = io::pipe()?;
            let mut ready = std::mem::replace(&mut launcher.ready, pending);
            let (receipt, mut forward) = io::pipe()?;
            let mut native = std::mem::replace(&mut launcher.cleanup.receipt, receipt);
            let frame = launcher.cleanup.frame.clone();
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?;
            rt.block_on(async {
                let mut startup = Box::pin(spawn(&mut command, launcher));
                let pid = tokio::task::spawn_blocking(move || {
                    let mut pid = [0; 4];
                    ready.read_exact(&mut pid).map(|()| u32::from_le_bytes(pid))
                });
                tokio::select! {
                    result = pid => assert_ne!(result??, 0),
                    _ = &mut startup => panic!("startup completed without readiness"),
                }
                drop(startup);
                drop(hold_ready);
                Ok::<_, io::Error>(())
            })?;

            let relay = std::thread::spawn({
                let path = path.clone();
                let renamed = renamed.clone();
                move || -> io::Result<()> {
                    let mut bytes = Vec::new();
                    native.read_to_end(&mut bytes)?;
                    assert_eq!(bytes, frame.as_bytes());
                    let err = OpenOptions::new()
                        .write(true)
                        .open(&path)
                        .err()
                        .ok_or_else(|| io::Error::other("launch file was unlocked early"))?;
                    assert_eq!(err.raw_os_error(), Some(32));
                    assert!(std::fs::rename(&path, renamed).is_err());
                    forward.write_all(&bytes)
                }
            });
            if shutdown {
                // Current-thread runtime: the detached reaper has not run yet.
                drop(rt);
            } else {
                rt.block_on(async {
                    tokio::time::timeout(Duration::from_secs(10), async {
                        while !relay.is_finished() {
                            tokio::time::sleep(Duration::from_millis(5)).await;
                        }
                    })
                    .await
                })?;
            }
            relay
                .join()
                .map_err(|_| io::Error::other("receipt relay panicked"))??;
            let start = std::time::Instant::now();
            loop {
                match std::fs::rename(&path, &renamed) {
                    Ok(()) => break,
                    Err(err)
                        if err.raw_os_error() == Some(32)
                            && start.elapsed() < Duration::from_secs(5) =>
                    {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(err) => return Err(err),
                }
            }
            OpenOptions::new().write(true).open(renamed)?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn exited_launcher_without_tree_receipt_is_not_a_successful_stop() -> io::Result<()> {
        let exe = std::env::current_exe()?;
        for content in ["", "1", "other session"] {
            let (_, launcher) = launch(&exe, vec![], false, None, vec![])?;
            let dir = launcher.cleanup.launcher.path();
            std::fs::write(dir.join("stop"), content)?;
            std::fs::write(dir.join("ready"), 42u32.to_le_bytes())?;
            // Even copying the exact nonce frame to a temp file cannot attest.
            std::fs::write(dir.join("receipt"), &launcher.cleanup.frame)?;
            let mut tree = ProcessTree::started(launcher.stop, launcher.cleanup);
            drop(launcher.image);
            drop(launcher.sources);
            let mut child = Command::new(&exe)
                .arg("--list")
                .stdout(Stdio::null())
                .spawn()?;
            assert!(child.wait().await?.success());
            assert!(tree.terminate(&mut child).await.is_err());
        }
        Ok(())
    }

    #[tokio::test]
    async fn readiness_failure_requires_an_independent_zero_process_receipt() -> io::Result<()> {
        let exe = std::env::current_exe()?;
        for authenticated in [true, false] {
            let (mut command, mut launcher) =
                launch(&exe, vec!["--list".into()], false, None, vec![])?;
            command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            // Disconnect the ready reader before launch. The native process
            // must still reap the target it created before its failed write.
            let (unrelated, hold) = io::pipe()?;
            launcher.ready = unrelated;
            if !authenticated {
                let (unrelated, closed) = io::pipe()?;
                drop(closed);
                launcher.cleanup.receipt = unrelated;
            }
            let close = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(100)).await;
                drop(hold);
            });
            let error = spawn_with_deadline(&mut command, launcher, Duration::from_millis(10))
                .await
                .err()
                .ok_or_else(|| io::Error::other("accepted missing readiness"))?;
            assert_eq!(
                arr_kernel_api::exec::tree_unconfirmed(&error),
                !authenticated
            );
            close.await?;
        }
        Ok(())
    }
}
