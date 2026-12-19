use super::contract::RawLine;
use crate::{error::ErrorCode, types::TranscriptStream};
use serde::Deserialize;
use std::time::Duration;

pub const PROMPT: &str = "Reply with exactly: OK";
pub const PASSIVE_TIMEOUT: Duration = Duration::from_secs(30);
pub const LIVE_TIMEOUT: Duration = Duration::from_secs(90);
#[derive(Clone, Deserialize)]
pub struct ErrorHint {
    #[serde(rename = "match")]
    pub matches: String,
    pub code: ErrorCode,
    pub hint: String,
}

pub fn version(lines: &[RawLine]) -> Option<String> {
    [TranscriptStream::Stdout, TranscriptStream::Stderr]
        .into_iter()
        .flat_map(|stream| lines.iter().filter(move |line| line.stream == stream))
        .filter_map(|line| std::str::from_utf8(&line.bytes).ok())
        .find_map(|line| {
            if line.len() > 128 {
                return None;
            }
            let token = line.split_whitespace().next_back()?;
            let token = token.strip_prefix('v').unwrap_or(token);
            let core = token.split(['-', '+']).next()?;
            (token.len() <= 48
                && token
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || b".-+".contains(&ch))
                && core.split('.').count() >= 2
                && core
                    .split('.')
                    .all(|part| !part.is_empty() && part.bytes().all(|ch| ch.is_ascii_digit())))
            .then(|| token.to_owned())
        })
}
