#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use kordox_ctx_mcp::{
    protocol::{serve, Limits, Server},
    scope::Scope,
};
use std::{env, io, path::PathBuf};

fn main() -> io::Result<()> {
    let mut args = env::args_os().skip(1);
    let (mut work, mut bundle, mut audit, mut baseline) = (None, None, None, None);
    let (mut bytes, mut tokens) = (None, None);
    let usage = || {
        io::Error::other("expected --worktree <dir> --audit <file-or-dir> [--bundle-root <dir>] [--baseline <sha>] [--max-response-bytes <bytes>] [--max-repo-map-tokens <tokens>]")
    };
    while let Some(flag) = args.next() {
        let value = args.next().ok_or_else(usage)?;
        match flag.to_str() {
            Some("--worktree" | "--worktree-root") if work.is_none() => {
                work = Some(PathBuf::from(value))
            }
            Some("--bundle-root") if bundle.is_none() => bundle = Some(PathBuf::from(value)),
            Some("--audit" | "--audit-dir") if audit.is_none() => {
                audit = Some(PathBuf::from(value))
            }
            Some("--baseline") if baseline.is_none() => {
                baseline = Some(value.into_string().map_err(|_| usage())?)
            }
            Some("--max-response-bytes") if bytes.is_none() => {
                bytes = Some(
                    value
                        .to_str()
                        .and_then(|s| s.parse().ok())
                        .ok_or_else(usage)?,
                )
            }
            Some("--max-repo-map-tokens") if tokens.is_none() => {
                tokens = Some(
                    value
                        .to_str()
                        .and_then(|s| s.parse().ok())
                        .ok_or_else(usage)?,
                )
            }
            _ => return Err(usage()),
        }
    }
    let limits = Limits::new(bytes, tokens)?;
    let scope = Scope::new(&work.ok_or_else(usage)?, bundle.as_deref())?;
    let server = Server::with_limits(
        scope,
        &audit.ok_or_else(usage)?,
        baseline.as_deref(),
        limits,
    )?;
    serve(server, io::stdin().lock(), io::stdout().lock())
}
