//! Normalize archived runner output without interpreting process exit status.

pub mod agy;
pub mod codex;
pub mod plain;
pub mod shapes;

use serde_json::Value;

use super::contract::AgentEvent;

pub use super::contract::ParserId;
pub use shapes::ParserCapabilities;

pub use arr_kernel_api::exec::{StreamParser, ToolOperand};

pub trait ParserFactory {
    fn create(self) -> Box<dyn StreamParser>;
}

impl ParserFactory for ParserId {
    fn create(self) -> Box<dyn StreamParser> {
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
    session_started: bool,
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
            let kind = event["type"].as_str();
            let mut events = match kind {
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
            // Claude stream-json identifies the conversation at the top level,
            // not by message.id, uuid, or a nested tool payload.
            if !self.session_started
                && (kind == Some("system") && event["subtype"] == "init"
                    || matches!(kind, Some("assistant" | "result")))
            {
                if let Some(id) = event["session_id"]
                    .as_str()
                    .filter(|id| arr_types::drivers::valid_session_ref(id))
                {
                    self.session_started = true;
                    events.insert(
                        0,
                        AgentEvent::SessionStarted {
                            session_ref: Some(id.to_owned()),
                        },
                    );
                }
            }
            return events;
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
        provider: None,
        code: "PROCESS_EXIT_NONZERO".into(),
        message: message.into(),
    }
}

#[test]
fn claude_uses_first_valid_top_level_session_and_preserves_result() {
    for first in [
        br#"{"type":"system","subtype":"init","session_id":"ok"}"#.as_slice(),
        br#"{"type":"assistant","session_id":"ok","message":{"id":"other"}}"#,
        br#"{"type":"result","session_id":"ok","result":"text"}"#,
    ] {
        let mut parser = TextStream::claude();
        let events: Vec<_> = [
            br#"{"type":"system","subtype":"init","session_id":""}"#.as_slice(),
            br#"{"type":"assistant","session_id":"a b","message":{"session_id":"nested"}}"#,
            br#"{"type":"tool","session_id":"wrong"}"#,
            first,
            br#"{"type":"result","session_id":"later","result":"text"}"#,
        ]
        .into_iter()
        .flat_map(|line| parser.parse_line(line))
        .filter(|e| !matches!(e, AgentEvent::Unknown))
        .collect();
        assert!(matches!(events.as_slice(), [
            AgentEvent::SessionStarted{session_ref:Some(id)},
            AgentEvent::Result{final_text:Some(text),..}
        ] if id=="ok" && text=="text"));
    }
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
