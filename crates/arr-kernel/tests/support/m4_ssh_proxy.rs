#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use std::{io, process::Command};

fn main() -> io::Result<std::process::ExitCode> {
    let mut args = std::env::args_os().skip(1).skip_while(|arg| arg != "--").skip(2);
    let program = args.next().ok_or_else(|| io::Error::other("Missing remote program"))?;
    let status = if program == "asnode" {
        let mut cmd = Command::new(env!("M4_ASNODE"));
        #[cfg(target_os = "macos")]
        if let Some(path) = std::env::var_os("PATH") {
            // GitHub macos-latest puts Homebrew's symlinked git ahead of /usr/bin/git.
            let mut dirs = vec![std::path::PathBuf::from("/usr/bin")];
            dirs.extend(std::env::split_paths(&path));
            cmd.env(
                "PATH",
                std::env::join_paths(dirs).map_err(io::Error::other)?,
            );
        }
        cmd.args(args)
            .arg("--work-root")
            .arg(env!("M4_WORK_ROOT"))
            .status()?
    } else {
        Command::new(env!("M4_FAKE")).args(args).status()?
    };
    Ok(if status.success() { std::process::ExitCode::SUCCESS } else { std::process::ExitCode::FAILURE })
}
