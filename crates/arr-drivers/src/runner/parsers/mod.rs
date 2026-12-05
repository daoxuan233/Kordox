//! Normalize archived runner output without interpreting process exit status.

pub mod agy;
pub mod codex;
pub mod plain;
pub mod shapes;

use serde_json::Value;

use crate::ipc::dto::TranscriptStream;

use super::contract::{AgentEvent, RawLine};

pub use super::contract::ParserId;
pub use shapes::ParserCapabilities;

pub trait StreamParser: Send {
    fn capabilities(&self) -> ParserCapabilities {
        ParserCapabilities::default()
    }

    fn set_work_dir(&mut self, _path: &std::path::Path) {}

    /// Return the original operands from the last record before preview redaction.
    fn take_tool_operands(&mut self) -> Vec<ToolOperand> {
        Vec::new()
    }

    /// Normalize one stdout line, including its original terminator when present.
    fn parse_line(&mut self, bytes: &[u8]) -> Vec<AgentEvent>;

    /// Call after archiving the raw line. Stderr is diagnostic, never stdout JSONL.
    fn feed(&mut self, line: &RawLine) -> Vec<AgentEvent> {
        match line.stream {
            TranscriptStream::Stdout => self.parse_line(&line.bytes),
            TranscriptStream::Stderr | TranscriptStream::Meta => unknown(),
        }
    }

    /// Emit a fallback Result at EOF if none was reported. Repeated calls are inert.
    /// Process exit, cancellation and timeout are handled by the runner.
    fn finish(&mut self) -> Vec<AgentEvent>;
}

impl ParserId {
    pub fn create(self) -> Box<dyn StreamParser> {
        match self {
            Self::AgyStreamJson => Box::new(agy::AgyParser::default()),
            Self::CodexExecJson => Box::new(codex::CodexParser::default()),
            Self::PlainText => Box::new(plain::PlainParser::default()),
            Self::TransportEvents => Box::new(TransportEvents),
            Self::ClaudeStreamJson => Box::new(TextStream::claude()),
            Self::JsonlText => Box::new(TextStream::default()),
        }
    }
}

#[derive(Default)]
struct TextStream {
    result: StreamResult,
    claude: bool,
}

impl TextStream {
    fn claude() -> Self {
        Self {
            claude: true,
            ..Self::default()
        }
    }
}

impl StreamParser for TextStream {
    fn parse_line(&mut self, bytes: &[u8]) -> Vec<AgentEvent> {
        let Ok(event) = serde_json::from_slice::<Value>(bytes) else {
            return unknown();
        };
        if self.claude {
            return match event["type"].as_str() {
                Some("result") => {
                    if let Some(text) = event["result"].as_str() {
                        self.result.text = Some(text.to_owned());
                    }
                    let is_error = event["is_error"] == true
                        || event["subtype"]
                            .as_str()
                            .is_some_and(|subtype| subtype != "success");
                    self.result
                        .complete(is_error, event["duration_ms"].as_u64())
                        .into_iter()
                        .collect()
                }
                Some("assistant") => {
                    if let Some(content) = event["message"]["content"].as_array() {
                        for text in content.iter().filter_map(|part| part["text"].as_str()) {
                            self.result.append(text);
                        }
                    }
                    unknown()
                }
                _ => unknown(),
            };
        }
        if let Some(text) = event.as_str().or_else(|| event["text"].as_str()) {
            self.result.append(text);
            return vec![AgentEvent::TextDelta {
                text: text.to_owned(),
            }];
        }
        unknown()
    }

    fn finish(&mut self) -> Vec<AgentEvent> {
        self.result.complete(false, None).into_iter().collect()
    }
}

#[derive(Default)]
pub struct StreamResult {
    text: Option<String>,
    emitted: bool,
}

impl StreamResult {
    pub fn append(&mut self, text: &str) {
        self.text.get_or_insert_with(String::new).push_str(text);
    }

    pub fn complete(&mut self, is_error: bool, duration_ms: Option<u64>) -> Option<AgentEvent> {
        if std::mem::replace(&mut self.emitted, true) {
            return None;
        }
        Some(AgentEvent::Result {
            final_text: self.text.take(),
            is_error,
            duration_ms,
        })
    }
}

pub fn unknown() -> Vec<AgentEvent> {
    vec![AgentEvent::Unknown]
}

pub fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.is_empty())
}

fn terminal_error(message: &str) -> AgentEvent {
    // Provider-specific error hints are applied by the runner, not inferred here.
    AgentEvent::Error {
        code: "PROCESS_EXIT_NONZERO".into(),
        message: message.into(),
    }
}

pub enum ToolOperand {
    Command(String),
    WritePath(String),
}

struct TransportEvents;

impl StreamParser for TransportEvents {
    fn parse_line(&mut self, _: &[u8]) -> Vec<AgentEvent> {
        Vec::new()
    }
    fn finish(&mut self) -> Vec<AgentEvent> {
        Vec::new()
    }
}
