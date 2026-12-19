use super::index::{parse, SOURCE_LIMIT};
use super::PAGE;
use crate::scope::Scope;
use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;

fn unavailable() -> io::Error {
    io::Error::other("baseline unavailable")
}

fn output(scope: &Scope, args: &[&str]) -> io::Result<Vec<u8>> {
    let o = scope.git()?.args(args).output()?;
    if !o.status.success() {
        return Err(unavailable());
    }
    Ok(o.stdout)
}

pub(crate) fn sha(s: &str) -> bool {
    (7..=64).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_hexdigit())
}

pub(crate) fn baseline(scope: &Scope, since: Option<&str>) -> io::Result<String> {
    if since.is_some_and(|s| !sha(s)) {
        return Err(unavailable());
    }
    let rev = format!("{}^{{commit}}", since.unwrap_or("HEAD"));
    let commit = output(scope, &["rev-parse", "--verify", &rev])?;
    let commit = std::str::from_utf8(&commit)
        .map_err(|_| unavailable())?
        .trim();
    if !sha(commit) {
        return Err(unavailable());
    }
    Ok(commit.to_owned())
}

fn supported(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|s| s.to_str()),
        Some("rs" | "ts" | "tsx" | "mts" | "cts")
    )
}

type Contracts = BTreeMap<PathBuf, BTreeSet<String>>;

fn tree(scope: &Scope, commit: &str) -> io::Result<Contracts> {
    let listing = output(scope, &["ls-tree", "-rlz", commit])?;
    let mut batch = scope
        .git()?
        .args(["cat-file", "--batch"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = batch.stdin.take().ok_or_else(unavailable)?;
    let mut reader = BufReader::new(batch.stdout.take().ok_or_else(unavailable)?);
    let result = (|| {
        let mut out = Contracts::new();
        for record in listing.split(|&b| b == 0).filter(|r| !r.is_empty()) {
            let Ok(record) = std::str::from_utf8(record) else {
                continue;
            };
            let (meta, path) = record.split_once('\t').ok_or_else(unavailable)?;
            let path = Path::new(path);
            if !supported(path) {
                continue;
            }
            let parts: Vec<_> = meta.split_ascii_whitespace().collect();
            if parts.len() != 4
                || !matches!(parts[0], "100644" | "100755")
                || parts[1] != "blob"
                || !sha(parts[2])
                || !scope.historical(path)
            {
                continue;
            }
            let size: u64 = parts[3].parse().map_err(|_| unavailable())?;
            if size > SOURCE_LIMIT {
                return Err(io::Error::other("source too large"));
            }
            writeln!(input, "{}", parts[2])?;
            let mut header = String::new();
            reader.read_line(&mut header)?;
            if header.trim_end() != format!("{} blob {size}", parts[2]) {
                return Err(unavailable());
            }
            let mut bytes = vec![0; size as usize];
            reader.read_exact(&mut bytes)?;
            let mut lf = [0];
            reader.read_exact(&mut lf)?;
            if lf != [b'\n'] {
                return Err(unavailable());
            }
            if let Ok(s) = std::str::from_utf8(&bytes) {
                out.insert(path.to_owned(), parse(path, s)?.contracts);
            }
        }
        Ok(out)
    })();
    drop(input);
    drop(reader);
    if result.is_err() {
        let _ = batch.kill();
    }
    let status = batch.wait()?;
    if result.is_ok() && !status.success() {
        return Err(unavailable());
    }
    result
}

pub(super) fn diff(scope: &Scope, commit: &str) -> io::Result<String> {
    let old = tree(scope, commit)?;
    let mut new = Contracts::new();
    scope.visit(|rel, file| {
        if !supported(rel) {
            return Ok(());
        }
        let mut bytes = Vec::new();
        file.take(SOURCE_LIMIT + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > SOURCE_LIMIT {
            return Err(io::Error::other("source too large"));
        }
        if let Ok(s) = std::str::from_utf8(&bytes) {
            new.insert(rel.to_owned(), parse(rel, s)?.contracts);
        }
        Ok(())
    })?;
    let mut out = String::new();
    let empty = BTreeSet::new();
    for path in old.keys().chain(new.keys()).collect::<BTreeSet<_>>() {
        let a = old.get(path).unwrap_or(&empty);
        let b = new.get(path).unwrap_or(&empty);
        for (sign, sig) in a
            .difference(b)
            .map(|s| ('-', s))
            .chain(b.difference(a).map(|s| ('+', s)))
        {
            let line = format!(
                "{sign} {}: {sig}\n",
                path.to_string_lossy().replace('\\', "/")
            );
            let n = line.floor_char_boundary((PAGE - out.len()).min(line.len()));
            out.push_str(&line[..n]);
            if n < line.len() || out.len() == PAGE {
                return Ok(out);
            }
        }
    }
    Ok(out)
}
