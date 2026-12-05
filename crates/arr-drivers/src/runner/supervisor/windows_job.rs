use std::{ffi::OsString, io, path::Path, time::Duration};
use tokio::process::{Child, Command};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub(super) const LAUNCH_FAILED: i32 = 0xe123_4101_u32 as i32;

pub(super) fn init_app() -> io::Result<()> {
    Ok(())
}

pub(super) struct ProcessTree {
    launcher: tempfile::TempDir,
    pid: u32,
}

impl ProcessTree {
    pub(super) fn pid(&self) -> u32 {
        self.pid
    }

    pub(super) async fn terminate(&mut self, child: &mut Child) -> io::Result<()> {
        if child.try_wait()?.is_some() {
            return Ok(());
        }
        let requested = std::fs::write(self.launcher.path().join("stop"), []).is_ok();
        let stopped = if requested {
            tokio::time::timeout(Duration::from_secs(1), child.wait())
                .await
                .ok()
        } else {
            None
        };
        if let Some(status) = stopped {
            status?;
            return Ok(());
        }
        child.start_kill()?;
        child.wait().await?;
        Ok(())
    }
}

pub(super) fn launch(
    program: &Path,
    args: Vec<OsString>,
    batch: bool,
) -> io::Result<(Command, tempfile::TempDir)> {
    let dir = tempfile::Builder::new()
        .prefix("arrangement-job-")
        .tempdir()?;
    let binary = dir.path().join("job-launcher.exe");
    std::fs::write(
        &binary,
        include_bytes!(concat!(env!("OUT_DIR"), "/job-launcher.exe")),
    )?;
    let mut command = Command::new(binary);
    command
        .creation_flags(CREATE_NO_WINDOW)
        .arg(std::process::id().to_string())
        .arg(dir.path().join("ready"))
        .arg(dir.path().join("stop"));
    if batch {
        use std::os::windows::process::CommandExt;
        let system_root = std::env::var_os("SystemRoot")
            .ok_or_else(|| io::Error::other("Windows system directory is unavailable"))?;
        command
            .arg(Path::new(&system_root).join("System32").join("cmd.exe"))
            .args(["/d", "/s", "/c"]);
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
    } else {
        command.arg(program).args(args);
    }
    Ok((command, dir))
}

pub(super) async fn spawn(
    command: &mut Command,
    launcher: tempfile::TempDir,
) -> io::Result<(Child, ProcessTree)> {
    let mut child = command.spawn()?;
    let ready = launcher.path().join("ready");
    let pid = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(bytes) = std::fs::read(&ready) {
                if let Ok(pid) = <[u8; 4]>::try_from(bytes) {
                    return Ok(u32::from_le_bytes(pid));
                }
            }
            if child.try_wait()?.is_some() && !ready.exists() {
                return Err(io::Error::other("Job launcher exited during startup"));
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    })
    .await
    .map_err(|_| io::Error::other("Windows job startup timed out"))??;
    Ok((child, ProcessTree { launcher, pid }))
}
