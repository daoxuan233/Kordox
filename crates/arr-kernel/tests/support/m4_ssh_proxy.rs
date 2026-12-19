#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use std::{io, process::Command};

fn main() -> io::Result<std::process::ExitCode> {
    let mut args = std::env::args_os().skip(1).skip_while(|arg| arg != "--").skip(2);
    let program = args.next().ok_or_else(|| io::Error::other("Missing remote program"))?;
    let status = if program == "asnode" {
        Command::new(env!("M4_ASNODE")).args(args).arg("--work-root").arg(env!("M4_WORK_ROOT")).status()?
    } else {
        Command::new(env!("M4_FAKE")).args(args).status()?
    };
    Ok(if status.success() { std::process::ExitCode::SUCCESS } else { std::process::ExitCode::FAILURE })
}
