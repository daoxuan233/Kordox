use crate::runner::contract::AgentEvent;

use super::{unknown, StreamParser, StreamResult};

#[derive(Default)]
pub struct PlainParser(StreamResult);

impl StreamParser for PlainParser {
    fn parse_line(&mut self, bytes: &[u8]) -> Vec<AgentEvent> {
        if self.0.emitted {
            return unknown();
        }
        let Ok(line) = std::str::from_utf8(bytes) else {
            return unknown();
        };
        if line.is_empty() {
            return Vec::new();
        }
        let text = match line.strip_suffix("\r\n") {
            Some(body) => format!("{body}\n"),
            None => line.to_owned(),
        };
        self.0.append(&text);
        vec![AgentEvent::TextDelta { text }]
    }

    fn finish(&mut self) -> Vec<AgentEvent> {
        self.0.complete(false, None).into_iter().collect()
    }
}
