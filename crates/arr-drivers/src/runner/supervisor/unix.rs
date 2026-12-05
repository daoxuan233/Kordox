use rustix::{
    io::Errno,
    process::{kill_process_group, Pid, Signal},
};
use std::{io, os::unix::process::CommandExt};
use tokio::process::{Child, Command};

pub(super) fn init_app() -> io::Result<()> {
    // Linux adopts orphaned grandchildren here so process groups can be reaped
    // even under a container init that never waits for orphaned children.
    #[cfg(target_os = "linux")]
    rustix::process::set_child_subreaper(Some(rustix::process::getpid()))?;
    Ok(())
}

pub(super) struct ProcessTree {
    group: Pid,
    armed: bool,
}

impl ProcessTree {
    pub(super) fn pid(&self) -> u32 {
        self.group.as_raw_pid() as u32
    }

    pub(super) async fn terminate(&mut self, child: &mut Child) -> io::Result<()> {
        self.signal()?;
        child.wait().await?;
        #[cfg(target_os = "linux")]
        self.reap().await?;
        self.armed = false;
        Ok(())
    }

    fn signal(&self) -> io::Result<()> {
        match kill_process_group(self.group, Signal::KILL) {
            Ok(()) | Err(Errno::SRCH) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    #[cfg(target_os = "linux")]
    async fn reap(&self) -> io::Result<()> {
        use rustix::process::{waitpgid, WaitOptions};
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            match waitpgid(self.group, WaitOptions::NOHANG) {
                Err(Errno::CHILD) => return Ok(()),
                Ok(Some(_)) | Err(Errno::INTR) => continue,
                Ok(None) if tokio::time::Instant::now() < deadline => {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                Ok(None) => return Err(io::Error::other("Process group did not exit")),
                Err(error) => return Err(error.into()),
            }
        }
    }
}

impl Drop for ProcessTree {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.signal();
        }
    }
}

pub(super) fn spawn(command: &mut Command) -> io::Result<(Child, ProcessTree)> {
    command.as_std_mut().process_group(0);
    let child = command.spawn()?;
    let group = child
        .id()
        .and_then(|pid| i32::try_from(pid).ok())
        .and_then(Pid::from_raw)
        .ok_or_else(|| io::Error::other("Process group leader PID is missing"))?;
    Ok((child, ProcessTree { group, armed: true }))
}
