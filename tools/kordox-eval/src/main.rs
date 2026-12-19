#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use std::ffi::OsString;
use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;

use kordox_eval::{load, Error};

const REPLAY_NOT_READY: u8 = 3;

fn compare(a: &Path, b: &Path) -> Result<(), Error> {
    #[derive(serde::Serialize)]
    struct Report<'a> {
        a: kordox_eval::Metrics<'a>,
        b: kordox_eval::Metrics<'a>,
    }
    let a = load(a)?;
    let b = load(b)?;
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let report = Report {
        a: a.metrics(),
        b: b.metrics(),
    };
    serde_json::to_writer_pretty(&mut out, &report).map_err(|err| Error::Io {
        operation: "write report",
        kind: err.io_error_kind().unwrap_or(io::ErrorKind::InvalidData),
    })?;
    writeln!(out).map_err(|err| Error::Io {
        operation: "write report",
        kind: err.kind(),
    })
}

fn run(args: &[OsString]) -> Result<u8, Error> {
    match args {
        [mode, path] if mode == "validate" => {
            load(Path::new(path))?;
            println!("valid");
            Ok(0)
        }
        [mode, a, b] if mode == "compare" => {
            compare(Path::new(a), Path::new(b))?;
            Ok(0)
        }
        [mode, path] if mode == "replay" => {
            load(Path::new(path))?.replay_compatibility()?;
            eprintln!("统一宿主未就绪（M3-B12）");
            Ok(REPLAY_NOT_READY)
        }
        _ => {
            eprintln!("usage: kordox-eval validate <trace> | compare <a> <b> | replay <trace>");
            Ok(2)
        }
    }
}

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).take(4).collect();
    match run(&args) {
        Ok(code) => ExitCode::from(code),
        Err(err) => {
            eprintln!("{err}");
            ExitCode::FAILURE
        }
    }
}
