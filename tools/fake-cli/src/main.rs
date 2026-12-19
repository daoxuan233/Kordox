#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

mod mcp;
mod script;
mod sha256;

use std::{
    env,
    ffi::OsString,
    fs::File,
    io::{self, BufRead, BufReader, Write},
    path::PathBuf,
    process::{Command, Stdio},
    thread,
    time::Duration,
};

const TREE_DEPTH: u32 = 3;
const DEFAULT_TREE_SLEEP: Duration = Duration::from_secs(60);

fn main() {
    let code = match run() {
        Ok(code) => code,
        Err(err) => {
            let _ = writeln!(io::stderr().lock(), "fake-cli: {err}");
            2
        }
    };
    std::process::exit(code);
}

#[derive(Default)]
struct Options {
    emit: Option<PathBuf>,
    rate: Option<u32>,
    children: u32,
    marker: Option<OsString>,
    depth: Option<u32>,
    eof: bool,
    sleep: Option<Duration>,
    exit_code: i32,
    stderr: Option<Vec<u8>>,
    absent: Vec<PathBuf>,
    required_file: Option<PathBuf>,
    write_marker: Option<PathBuf>,
    wait_for_file: Option<PathBuf>,
    hold_first: Option<PathBuf>,
    mixed_verify_log: bool,
}

fn run() -> io::Result<i32> {
    let mut args = env::args_os().skip(1).peekable();
    match args.peek().and_then(|arg| arg.to_str()) {
        Some("--version") => {
            println!("fake-cli 1.2.3");
            return Ok(0);
        }
        Some("--print-invocation") => {
            let program = env::args_os()
                .next()
                .ok_or_else(|| invalid("Missing argv[0]"))?;
            println!("{}", program.to_string_lossy());
            return Ok(0);
        }
        Some("--list-models") => {
            println!(r#"{{"models":["fixture/primary","fixture:other", "fixture/primary"]}}"#);
            return Ok(0);
        }
        Some("--auth-status") => return Ok(0),
        Some("--driver-echo") => return driver_echo(args.skip(1)),
        Some("--mcp-config") => return mcp::run(args.skip(1)),
        Some("-p") => {
            let stdin = io::read_to_string(io::stdin().lock())?;
            if stdin.is_empty() {
                return Err(invalid("Expected a prompt on stdin"));
            }
            println!(r#"{{"type":"result","subtype":"success","is_error":false,"result":"OK"}}"#);
            return Ok(0);
        }
        Some("script") => return script::run(args.skip(1)),
        // The production Codex sandbox profile binds the exact exec argv.
        // Replay that surface without changing or weakening the profile.
        Some("exec") if env::var_os("ARR_FAKE_SCENARIO").is_some() => return script::codex(args),
        _ => (),
    }

    let mut options = Options::default();
    while let Some(flag) = args.next() {
        let mut value = || args.next().ok_or_else(|| invalid("Missing option value"));
        match flag.to_str() {
            Some("--emit") => options.emit = Some(value()?.into()),
            Some("--rate") => {
                let rate = parse(&value()?)?;
                if rate == 0 {
                    return Err(invalid("Replay rate must be positive"));
                }
                options.rate = Some(rate);
            }
            Some("--spawn-children") => options.children = parse(&value()?)?,
            Some("--marker") => options.marker = Some(value()?),
            Some("--tree-depth") => options.depth = Some(parse(&value()?)?),
            Some("--read-stdin-until-eof") => options.eof = true,
            Some("--sleep") => {
                options.sleep = Some(
                    Duration::try_from_secs_f64(parse(&value()?)?)
                        .map_err(|_| invalid("Invalid sleep duration"))?,
                );
            }
            Some("--exit-code") => options.exit_code = parse(&value()?)?,
            Some("--stderr-bytes") => options.stderr = Some(hex_bytes(value()?)?),
            Some("--expect-absent") => options.absent.push(value()?.into()),
            Some("--require-file") => options.required_file = Some(value()?.into()),
            Some("--write-marker") => options.write_marker = Some(value()?.into()),
            Some("--wait-for-file") => options.wait_for_file = Some(value()?.into()),
            Some("--hold-first") => options.hold_first = Some(value()?.into()),
            Some("--mixed-verify-log") => options.mixed_verify_log = true,
            _ => return Err(invalid("Unknown option")),
        }
    }
    execute(options)
}

fn driver_echo(args: impl Iterator<Item = OsString>) -> io::Result<i32> {
    let mut args = args;
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--model")) {
        return Err(invalid("Expected model flag"));
    }
    let model = args.next().ok_or_else(|| invalid("Expected a model"))?;
    if !model.to_string_lossy().starts_with("fixture")
        || args.next().as_deref() != Some(std::ffi::OsStr::new("--readonly"))
    {
        return Err(invalid("Expected fixture model and read-only flag"));
    }
    let prompt = match args.next().as_deref().and_then(std::ffi::OsStr::to_str) {
        Some("--prompt") => args
            .next()
            .ok_or_else(|| invalid("Missing argv prompt"))?
            .to_string_lossy()
            .into_owned(),
        Some("--prompt-file") => {
            std::fs::read_to_string(args.next().ok_or_else(|| invalid("Missing prompt file"))?)?
        }
        None => io::read_to_string(io::stdin().lock())?,
        _ => return Err(invalid("Unknown prompt delivery")),
    };
    if prompt.is_empty() || args.next().is_some() {
        return Err(invalid("Expected exactly one prompt"));
    }
    println!("OK");
    Ok(0)
}

fn execute(options: Options) -> io::Result<i32> {
    for path in &options.absent {
        if path.exists() {
            return Err(invalid("Unexpected file in fixture checkout"));
        }
    }
    if let Some(path) = options.write_marker {
        std::fs::write(path, "fixture marker")?;
    }
    if let Some(path) = options.wait_for_file {
        while !path.exists() {
            thread::sleep(Duration::from_millis(20));
        }
    }
    if let Some(path) = options.hold_first {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
        {
            Ok(mut marker) => {
                let mut child = Command::new(env::current_exe()?)
                    .args(["--sleep", "600"])
                    .stdin(Stdio::null())
                    .spawn()?;
                writeln!(marker, "{} {}", std::process::id(), child.id())?;
                child.wait()?;
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
            Err(error) => return Err(error),
        }
    }
    if options.required_file.is_some_and(|path| !path.is_file()) {
        return Ok(1);
    }
    let mut children = Vec::new();
    if options.children > 0 || options.depth.is_some() {
        let marker = options
            .marker
            .as_deref()
            .filter(|marker| !marker.is_empty())
            .ok_or_else(|| invalid("Tree mode requires --marker"))?;
        let depth = options.depth.unwrap_or(TREE_DEPTH);
        let sleep = options.sleep.unwrap_or(DEFAULT_TREE_SLEEP);
        if depth > 0 {
            for _ in 0..options.children {
                children.push(
                    Command::new(env::current_exe()?)
                        .args(["--marker"])
                        .arg(marker)
                        .args([
                            "--spawn-children",
                            "1",
                            "--tree-depth",
                            &(depth - 1).to_string(),
                            "--sleep",
                            &sleep.as_secs_f64().to_string(),
                        ])
                        .stdin(Stdio::null())
                        .spawn()?,
                );
            }
        }
    }

    if let Some(path) = options.emit {
        let mut fixture = BufReader::new(File::open(path)?);
        let mut output = io::stdout().lock();
        let interval = options
            .rate
            .map(|rate| Duration::from_secs_f64(1.0 / f64::from(rate)));
        let mut line = Vec::new();
        while fixture.read_until(b'\n', &mut line)? > 0 {
            output.write_all(&line)?;
            output.flush()?;
            line.clear();
            if let Some(interval) = interval {
                thread::sleep(interval);
            }
        }
    }
    if let Some(bytes) = options.stderr {
        io::stderr().lock().write_all(&bytes)?;
    }
    if options.mixed_verify_log {
        mixed_verify_log()?;
    }
    if options.eof {
        let (bytes, sha256) = sha256::digest(io::stdin().lock())?;
        writeln!(
            io::stdout().lock(),
            r#"{{"bytes":{bytes},"sha256":"{sha256}"}}"#
        )?;
    }
    if let Some(duration) = options
        .sleep
        .or_else(|| options.depth.map(|_| DEFAULT_TREE_SLEEP))
    {
        thread::sleep(duration);
    }
    for mut child in children {
        let _ = child.wait()?;
    }
    Ok(options.exit_code)
}

fn mixed_verify_log() -> io::Result<()> {
    for (stderr, line) in [
        (false, "-----BEGIN PRIVATE KEY-----"),
        (true, "-----BEGIN PRIVATE KEY-----"),
        (true, "stderr-key-fragment"),
        (true, "-----END PRIVATE KEY-----"),
        (false, "stdout-key-fragment"),
        (true, "stderr diagnostic {"),
        (false, "-----END PRIVATE KEY-----"),
        (false, "stdout diagnostic {\"items\": [{\"apiKey\":"),
        (true, "\"password\":"),
        (false, "\"stdout-json-fragment\"}]}"),
        (true, "\"stderr-json-fragment\"}"),
    ] {
        if stderr {
            let mut pipe = io::stderr().lock();
            writeln!(pipe, "{line}")?;
            pipe.flush()?;
        } else {
            let mut pipe = io::stdout().lock();
            writeln!(pipe, "{line}")?;
            pipe.flush()?;
        }
        thread::sleep(Duration::from_millis(25));
    }
    Ok(())
}

fn parse<T: std::str::FromStr>(arg: &std::ffi::OsStr) -> io::Result<T> {
    arg.to_str()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| invalid("Invalid option value"))
}

fn hex_bytes(arg: OsString) -> io::Result<Vec<u8>> {
    let bytes = arg.as_encoded_bytes();
    let (pairs, remainder) = bytes.as_chunks::<2>();
    if !remainder.is_empty() {
        return Err(invalid("Expected an even number of hex digits"));
    }
    pairs
        .iter()
        .map(|[hi, lo]| {
            let hi = char::from(*hi).to_digit(16);
            let lo = char::from(*lo).to_digit(16);
            hi.zip(lo)
                .map(|(hi, lo)| (hi * 16 + lo) as u8)
                .ok_or_else(|| invalid("Expected hex digits"))
        })
        .collect()
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}
