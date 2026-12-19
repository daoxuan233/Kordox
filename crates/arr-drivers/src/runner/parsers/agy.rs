use std::collections::{hash_map::Entry, HashMap};

use serde_json::Value;

use crate::runner::contract::{AgentEvent, ParserCapabilities as SpanCapabilities};

use super::{
    nonempty, shapes, terminal_error, unknown, ParserCapabilities, StreamParser, StreamResult,
};

#[derive(Default)]
pub struct AgyParser {
    result: StreamResult,
    active_tools: HashMap<u64, String>,
}

impl StreamParser for AgyParser {
    fn capabilities(&self) -> ParserCapabilities {
        ParserCapabilities {
            span: SpanCapabilities {
                file: true,
                usage: true,
                duration: true,
                ..SpanCapabilities::default()
            },
            has_tool_events: true,
            has_remote_job: false,
        }
    }

    fn parse_line(&mut self, bytes: &[u8]) -> Vec<AgentEvent> {
        if self.result.emitted {
            return unknown();
        }
        let Ok(line) = serde_json::from_slice::<Value>(bytes) else {
            return unknown();
        };
        match line["event"].as_str() {
            Some("init") if line["init"].is_object() => vec![AgentEvent::SessionStarted {
                session_ref: nonempty(&line["conversation_id"]).map(str::to_owned),
            }],
            Some("step_update") => self.step(&line["step_update"]),
            Some("result") if line["result"].is_object() => self.terminal(&line["result"]),
            _ => unknown(),
        }
    }

    fn finish(&mut self) -> Vec<AgentEvent> {
        self.active_tools.clear();
        self.result.complete(false, None).into_iter().collect()
    }
}

impl AgyParser {
    fn step(&mut self, step: &Value) -> Vec<AgentEvent> {
        match (step["step_type"].as_str(), step["state"].as_str()) {
            (Some("agent_response"), Some("ACTIVE" | "DONE")) => match &step["text_delta"] {
                Value::String(text) if !text.is_empty() => {
                    self.result.append(text);
                    vec![AgentEvent::TextDelta { text: text.clone() }]
                }
                Value::String(_) | Value::Null => Vec::new(),
                _ => unknown(),
            },
            (Some("tool"), Some(state @ ("ACTIVE" | "DONE"))) => self.tool_step(step, state),
            (Some("user_input" | "error_message"), Some("DONE")) => Vec::new(),
            _ => unknown(),
        }
    }

    fn tool_step(&mut self, step: &Value, state: &str) -> Vec<AgentEvent> {
        let Some(index) = step["step_index"].as_u64() else {
            return unknown();
        };
        let info = &step["tool_info"];
        let name = nonempty(&step["tool_name"]).or_else(|| nonempty(&info["name"]));
        let call_id = Some(index.to_string());
        if state == "ACTIVE" {
            let Some(name) = name else {
                return unknown();
            };
            let Entry::Vacant(entry) = self.active_tools.entry(index) else {
                return Vec::new();
            };
            entry.insert(name.to_owned());
            let (shape, target) = shapes::agy_tool(name, &info["parameters"]);
            return vec![AgentEvent::ToolCall {
                shape,
                name: name.to_owned(),
                target,
                detail: None,
                call_id,
            }];
        }

        let active_name = self.active_tools.remove(&index);
        let Some(name) = active_name.as_deref().or(name) else {
            return unknown();
        };
        let ok = if name == "run_command" {
            info["output"].as_str().and_then(command_ok)
        } else {
            None
        };
        vec![AgentEvent::ToolResult {
            call_id,
            ok,
            duration_ms: duration_ms(&step["duration_seconds"]),
            shape: None,
            name: None,
            detail: None,
        }]
    }

    fn terminal(&mut self, result: &Value) -> Vec<AgentEvent> {
        let mut events = Vec::new();
        // Step usage is partial and must not be counted again.
        let usage = &result["usage"];
        if usage.is_object() {
            events.push(AgentEvent::Usage {
                input: usage["input_tokens"].as_u64(),
                output: usage["output_tokens"].as_u64(),
                cached: usage["cache_read_tokens"].as_u64(),
            });
        }
        let is_error = result["status"].as_str() != Some("SUCCESS")
            || result["finished_reason"].as_str() == Some("error");
        if is_error {
            use arr_types::execution::TextSource;
            let text = nonempty(&result["error"]);
            let source = if text.is_some() {
                TextSource::Terminal
            } else {
                TextSource::None
            };
            let mut event = terminal_error(text.unwrap_or("agy reported an unsuccessful result"));
            if let AgentEvent::Error { provider, .. } = &mut event {
                *provider = crate::runner::classify::failure(
                    super::ParserId::AgyStreamJson,
                    source,
                    text,
                    result,
                );
            }
            events.push(event);
        }
        if let Some(response) = result["response"].as_str() {
            self.result.text = (!response.is_empty()).then(|| response.to_owned());
        }
        self.active_tools.clear();
        events.extend(
            self.result
                .complete(is_error, duration_ms(&result["duration_seconds"])),
        );
        events
    }
}

fn duration_ms(seconds: &Value) -> Option<u64> {
    let seconds = seconds.as_f64()?;
    let millis = (seconds * 1000.0).round();
    (seconds >= 0.0 && millis < u64::MAX as f64).then_some(millis as u64)
}

fn command_ok(output: &str) -> Option<bool> {
    // Inspect the status header only, never the command's own output.
    output
        .lines()
        .take_while(|line| !line.is_empty())
        .find_map(|line| {
            let code = line
                .strip_prefix("Command exited with code ")?
                .strip_suffix('.')?;
            code.parse::<i64>().ok().map(|code| code == 0)
        })
}
