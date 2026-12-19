use std::{
    env,
    ffi::OsString,
    fmt::Write as _,
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

use super::{execute, invalid, Options};

pub(super) fn run(args: impl Iterator<Item = OsString>) -> io::Result<i32> {
    let mut args = args.map(|arg| {
        arg.into_string()
            .map_err(|_| invalid("Expected UTF-8 script arguments"))
    });
    let mut dir = None;
    let mut role = None;
    let mut format = None;
    let mut prompt = None;
    while let Some(arg) = args.next() {
        let arg = arg?;
        let mut value = || {
            args.next()
                .ok_or_else(|| invalid("Missing script option"))?
        };
        match arg.as_str() {
            "--scenario" => dir = Some(PathBuf::from(value()?)),
            "--role" => role = Some(value()?),
            "--format" => format = Some(value()?),
            _ if format.as_deref() == Some("agy") && !arg.starts_with("--") && prompt.is_none() => {
                prompt = Some(arg)
            }
            _ => return Err(invalid("Unknown script option")),
        }
    }
    let role = role.ok_or_else(|| invalid("Missing script --role"))?;
    let format = format.ok_or_else(|| invalid("Missing script --format"))?;
    if !matches!(format.as_str(), "agy" | "codex") {
        return Err(invalid("Invalid script format"));
    }
    let Some(dir) = dir.or_else(scenario) else {
        // The older desktop E2E config passes a staged reply.jsonl, not a
        // scenario directory. Keep its local replay unchanged.
        if format == "agy" && Path::new("reply.jsonl").is_file() {
            return execute(Options {
                emit: Some("reply.jsonl".into()),
                sleep: Some(Duration::from_millis(500)),
                ..Options::default()
            });
        }
        return Err(invalid("Missing script --scenario"));
    };
    replay(&dir, &role, &format, prompt.as_deref().unwrap_or(""), "")
}

pub(super) fn codex(args: impl Iterator<Item = OsString>) -> io::Result<i32> {
    let args: Vec<_> = args
        .map(|arg| {
            arg.into_string()
                .map_err(|_| invalid("Expected UTF-8 Codex arguments"))
        })
        .collect::<Result<_, _>>()?;
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    if let ["exec", "--json", "-m", "gemini", "-c", effort, "--sandbox", "read-only", "--skip-git-repo-check", "--ignore-user-config", "-"] =
        args.as_slice()
    {
        let dir = scenario().ok_or_else(|| invalid("Missing ARR_FAKE_SCENARIO"))?;
        let argv = env::args().collect::<Vec<_>>().join("\0");
        fs::write(dir.join("review.argv"), argv)?;
        return replay_stdin("gemini-review", "review", effort);
    }
    let ["exec", "--json", "-m", model, "-c", effort, "--sandbox", "workspace-write", "--skip-git-repo-check", "--ignore-user-config", options @ .., "-"] =
        args.as_slice()
    else {
        return Err(invalid("Unexpected Codex sandbox argv"));
    };
    let options = if cfg!(windows) {
        options
            .strip_prefix(&["-c", r#"windows.sandbox="elevated""#])
            .ok_or_else(|| invalid("Missing Windows sandbox setting"))?
    } else {
        options
    };
    if !matches!(
        options,
        ["-c", r#"approval_policy="never""#]
            | [
                "-c",
                r#"approval_policy="never""#,
                "-c",
                "sandbox_workspace_write.exclude_tmpdir_env_var=true",
                "-c",
                "sandbox_workspace_write.exclude_slash_tmp=true"
            ]
    ) {
        return Err(invalid("Unexpected Codex sandbox options"));
    }
    let role = if *model == "gemini" {
        "gemini"
    } else {
        "codex"
    };
    replay_stdin(role, "codex", effort)
}

fn replay_stdin(role: &str, format: &str, effort: &str) -> io::Result<i32> {
    let mut prompt = String::new();
    io::stdin()
        .lock()
        .take(131_073)
        .read_to_string(&mut prompt)?;
    if prompt.len() > 131_072 {
        return Err(invalid("Codex prompt exceeds the fixture budget"));
    }
    let dir = scenario().ok_or_else(|| invalid("Missing ARR_FAKE_SCENARIO"))?;
    if format == "review" && dir.join("original.patch").is_file() {
        // Follow only the assigned fixture manifest, from the reviewer's own cwd.
        let work = env::current_dir()?;
        let id = prompt
            .lines()
            .find_map(|s| s.strip_prefix("Full context: .kordox/ctx/"))
            .and_then(|s| s.strip_suffix("/MANIFEST.md"))
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(|| invalid("Missing review bundle"))?;
        let base = format!(".kordox/ctx/{id}");
        let manifest = safe_path(&work, &format!("{base}/MANIFEST.md"), false)?;
        if !fs::read_to_string(manifest)?.contains("changes/review.patch") {
            return Err(invalid("Missing review patch"));
        }
        let patch = safe_path(&work, &format!("{base}/changes/review.patch"), false)?;
        fs::write(dir.join("review.received"), fs::read(patch)?)?;
    }
    replay(&dir, role, format, &prompt, effort)
}

fn scenario() -> Option<PathBuf> {
    env::var_os("ARR_FAKE_SCENARIO").map(PathBuf::from)
}

fn replay(dir: &Path, role: &str, format: &str, prompt: &str, effort: &str) -> io::Result<i32> {
    if role.is_empty()
        || !role
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return Err(invalid("Invalid script role or format"));
    }
    let dir = fs::canonicalize(dir)?;
    let work = env::current_dir()?;
    let n = log_call(&dir, role, format, &work, prompt, effort)?;
    let stem = format!("{role}.{n}");
    let ops = dir.join(format!("{stem}.ops"));
    let exit = read_optional(&dir.join(format!("{stem}.exit")))?
        .map(|value| {
            value
                .trim()
                .parse()
                .map_err(|_| invalid("Expected a numeric fixture exit code"))
        })
        .transpose()?
        .unwrap_or(0);
    let mut children = Vec::new();
    if let Some(ops) = read_optional(&ops)? {
        if format != "codex" {
            return Err(invalid("Only Codex fixtures can write files"));
        }
        let isolated = env::var_os("ARR_FAKE_WORK_ROOT")
            .and_then(|root| fs::canonicalize(root).ok())
            .is_some_and(|root| {
                fs::canonicalize(&work).is_ok_and(|work| work != root && work.starts_with(root))
            });
        if (!isolated && work.file_name().is_none_or(|name| name != "work"))
            || !plain(&fs::symlink_metadata(&work)?)
        {
            return Err(invalid("Codex fixture requires a span work directory"));
        }
        for line in ops
            .lines()
            .filter(|line| !line.is_empty() && !line.starts_with('#'))
        {
            let parts: Vec<_> = line.split('\t').collect();
            match parts.as_slice() {
                ["write", path, source] => {
                    let target = safe_path(&work, path, true)?;
                    let source = safe_path(&dir, source, false)?;
                    fs::write(target, fs::read(source)?)?;
                }
                ["delete", path] => fs::remove_file(safe_path(&work, path, false)?)?,
                ["expect", path, source] => {
                    let target = safe_path(&work, path, false)?;
                    let source = safe_path(&dir, source, false)?;
                    if fs::read(target)? != fs::read(source)? {
                        return Err(invalid("Codex fixture did not inherit the expected file"));
                    }
                }
                ["children"] => children.push(
                    std::process::Command::new(env::current_exe()?)
                        .args(["--spawn-children", "1", "--marker"])
                        .arg(&dir)
                        .args(["--sleep", "60"])
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .spawn()?,
                ),
                ["wait", path] => {
                    let flag = safe_path(&dir, path, false)?;
                    let deadline = Instant::now() + Duration::from_secs(30);
                    while !flag.is_file() {
                        if Instant::now() >= deadline {
                            return Err(invalid("Fixture release was not signalled"));
                        }
                        thread::sleep(Duration::from_millis(20));
                    }
                }
                _ => return Err(invalid("Invalid Codex .ops entry")),
            }
        }
    }
    let result = execute(Options {
        emit: Some(dir.join(format!("{stem}.jsonl"))),
        exit_code: exit,
        ..Options::default()
    });
    for mut child in children {
        // The usual cancellation path lets the runner reap the full tree.
        // On a normal finish, wait for the fixture descendants as well.
        let _ = child.wait();
    }
    result
}

fn log_call(
    dir: &Path,
    role: &str,
    format: &str,
    cwd: &Path,
    prompt: &str,
    effort: &str,
) -> io::Result<u32> {
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("script.lock"))?;
    lock.lock()?;
    let counter = dir.join(format!("{role}.counter"));
    let n = read_optional(&counter)?
        .map(|count| {
            count
                .trim()
                .parse::<u32>()
                .map_err(|_| invalid("Invalid script counter"))
        })
        .transpose()?
        .unwrap_or(0)
        .checked_add(1)
        .ok_or_else(|| invalid("Script counter overflow"))?;
    fs::write(counter, n.to_string())?;
    let row = format!(
        "{{\"role\":{},\"format\":{},\"n\":{n},\"pid\":{},\"cwd\":{},\"prompt\":{},\"effort\":{}}}\n",
        quote(role), quote(format), std::process::id(), quote(&cwd.to_string_lossy()), quote(prompt), quote(effort),
    );
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("calls.log"))?
        .write_all(row.as_bytes())?;
    Ok(n)
}

fn read_optional(path: &Path) -> io::Result<Option<String>> {
    match File::open(path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
        Ok(mut file) => {
            let mut value = String::new();
            file.read_to_string(&mut value)?;
            Ok(Some(value))
        }
    }
}

fn safe_path(base: &Path, path: &str, create_parents: bool) -> io::Result<PathBuf> {
    let mut result = base.to_owned();
    let mut parts = path.split('/').peekable();
    while let Some(part) = parts.next() {
        if part.is_empty()
            || part == "."
            || part.contains("..")
            || part.ends_with(['.', ' '])
            || part.bytes().any(|b| b < 32 || b"<>:\"\\|?*".contains(&b))
        {
            return Err(invalid("Expected a contained, portable fixture path"));
        }
        let stem = part
            .split('.')
            .next()
            .unwrap_or(part)
            .trim_end_matches(' ')
            .to_ascii_uppercase();
        if matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        ) || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|tail| {
                matches!(
                    tail,
                    "1" | "2"
                        | "3"
                        | "4"
                        | "5"
                        | "6"
                        | "7"
                        | "8"
                        | "9"
                        | "\u{b9}"
                        | "\u{b2}"
                        | "\u{b3}"
                )
            })
        {
            return Err(invalid("Device names are not fixture paths"));
        }
        result.push(part);
        let is_parent = parts.peek().is_some();
        match fs::symlink_metadata(&result) {
            Ok(meta) if plain(&meta) && meta.is_dir() == is_parent => (),
            Ok(_) => return Err(invalid("Fixture path is not a regular file or directory")),
            Err(err) if err.kind() == io::ErrorKind::NotFound && is_parent && create_parents => {
                fs::create_dir(&result)?
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound && !is_parent => (),
            Err(err) => return Err(err),
        }
    }
    Ok(result)
}

fn plain(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    meta.is_dir() || meta.is_file()
}

fn quote(text: &str) -> String {
    let mut out = String::from("\"");
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            ch if ch.is_control() => {
                let _ = write!(out, "\\u{:04x}", u32::from(ch));
            }
            ch => out.push(ch),
        }
    }
    out.push('"');
    out
}
