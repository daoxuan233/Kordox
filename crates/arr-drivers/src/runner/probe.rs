use super::{
    contract::{AgentEvent, ParserId, RawLine},
    supervisor::{ProcessSupervisor, SpawnSpec},
};
use crate::{
    error::{AppError, ErrorCode},
    types::TranscriptStream,
};
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;

pub const PROMPT: &str = "Reply with exactly: OK";
pub const PASSIVE_TIMEOUT: Duration = Duration::from_secs(30);
pub const LIVE_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_OUTPUT: usize = 1024 * 1024;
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

// Doctor only checks the terminal reply; full event normalization belongs to BE-06.
pub fn successful_reply(parser: ParserId, lines: &[RawLine]) -> bool {
    let stdout = lines
        .iter()
        .filter(|line| line.stream == TranscriptStream::Stdout);
    if parser == ParserId::PlainText {
        let bytes: Vec<_> = stdout.flat_map(|line| line.bytes.iter().copied()).collect();
        return std::str::from_utf8(&bytes).is_ok_and(|text| text.trim() == "OK");
    }
    if matches!(parser, ParserId::ClaudeStreamJson | ParserId::JsonlText) {
        let mut parser = parser.create();
        let mut result = None;
        for line in stdout {
            for event in parser.feed(line) {
                if let AgentEvent::Result {
                    final_text,
                    is_error,
                    ..
                } = event
                {
                    result = Some(!is_error && final_text.is_some_and(|text| text.trim() == "OK"));
                }
            }
        }
        return result.unwrap_or_else(|| parser.finish().into_iter().any(|event| matches!(event,
            AgentEvent::Result { final_text: Some(text), is_error: false, .. } if text.trim() == "OK"
        )));
    }
    let mut last_reply = None;
    let mut complete = false;
    for event in stdout.filter_map(|line| serde_json::from_slice::<Value>(&line.bytes).ok()) {
        match parser {
            ParserId::AgyStreamJson if event["event"] == "result" => {
                let result = &event["result"];
                complete = result["status"]
                    .as_str()
                    .is_some_and(|status| status != "ERROR")
                    && result["error"].as_str().is_none_or(str::is_empty)
                    && result["finished_reason"] != "error";
                last_reply = result["response"].as_str().map(|text| text.trim() == "OK");
            }
            ParserId::CodexExecJson
                if event["type"] == "item.completed"
                    && event["item"]["type"] == "agent_message" =>
            {
                last_reply = event["item"]["text"]
                    .as_str()
                    .map(|text| text.trim() == "OK");
            }
            ParserId::CodexExecJson if event["type"] == "turn.completed" => complete = true,
            ParserId::CodexExecJson if event["type"] == "turn.failed" => complete = false,
            _ => {}
        }
    }
    complete && last_reply == Some(true)
}

pub async fn collect_probe_output(
    supervisor: &ProcessSupervisor,
    spec: SpawnSpec,
    hints: &[ErrorHint],
) -> Result<Vec<RawLine>, AppError> {
    let mut child = supervisor.spawn(spec).await?;
    let mut lines = child.lines().ok_or_else(|| {
        AppError::new(ErrorCode::ConfigInvalid, "Missing process output receiver")
    })?;
    let mut output = Vec::new();
    let mut bytes = 0usize;
    while let Some(line) = lines.recv().await {
        let line = line?;
        bytes = bytes.saturating_add(line.bytes.len());
        if bytes <= MAX_OUTPUT {
            output.push(line);
        }
    }
    let exit = child.wait().await?;
    if exit.code != Some(0) {
        if let Some(hint) = hints.iter().find(|hint| {
            !hint.matches.is_empty()
                && output
                    .iter()
                    .any(|line| String::from_utf8_lossy(&line.bytes).contains(&hint.matches))
        }) {
            return Err(AppError::new(hint.code, &hint.hint));
        }
        let code = exit
            .code
            .map_or_else(|| "unknown".to_owned(), |code| code.to_string());
        return Err(AppError::new(
            ErrorCode::ProcessExitNonZero,
            format!("CLI exited with code {code}"),
        ));
    }
    if bytes > MAX_OUTPUT {
        return Err(AppError::new(
            ErrorCode::ProcessExitNonZero,
            "CLI output exceeded the Doctor limit",
        ));
    }
    Ok(output)
}
