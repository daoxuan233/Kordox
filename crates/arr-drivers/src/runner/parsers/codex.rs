#[cfg(test)]
use crate::test_support::AssertValue as _;

use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use crate::runner::contract::{AgentEvent, ParserCapabilities as SpanCapabilities, ShapeType};

use super::{
    nonempty, terminal_error, unknown, ParserCapabilities, StreamParser, StreamResult, ToolOperand,
};

#[derive(Default)]
pub struct CodexParser {
    result: StreamResult,
    pending_error: Option<String>,
    operands: Vec<ToolOperand>,
    work_dir: Option<PathBuf>,
}

impl StreamParser for CodexParser {
    fn capabilities(&self) -> ParserCapabilities {
        ParserCapabilities {
            span: SpanCapabilities {
                file: true,
                mcp: true,
                usage: true,
                ..SpanCapabilities::default()
            },
            has_tool_events: true,
            ..ParserCapabilities::default()
        }
    }

    fn set_work_dir(&mut self, path: &Path) {
        self.work_dir = Some(path.to_owned());
    }

    fn take_tool_operands(&mut self) -> Vec<ToolOperand> {
        std::mem::take(&mut self.operands)
    }

    fn parse_line(&mut self, bytes: &[u8]) -> Vec<AgentEvent> {
        if self.result.emitted {
            return unknown();
        }
        let Ok(line) = serde_json::from_slice::<Value>(bytes) else {
            return unknown();
        };
        match line["type"].as_str() {
            Some("thread.started") => vec![AgentEvent::SessionStarted {
                session_ref: nonempty(&line["thread_id"]).map(str::to_owned),
            }],
            Some("turn.started") => Vec::new(),
            Some("item.started") => self.item(&line["item"], false),
            Some("item.completed") => self.item(&line["item"], true),
            Some("error") => {
                // The top-level diagnostic is often repeated by turn.failed.
                if let Some(message) = nonempty(&line["message"]) {
                    self.pending_error = Some(message.to_owned());
                }
                unknown()
            }
            Some("turn.completed") => self.terminal(&line, false),
            Some("turn.failed") => self.terminal(&line, true),
            _ => unknown(),
        }
    }

    fn finish(&mut self) -> Vec<AgentEvent> {
        self.pending_error = None;
        self.result.complete(false, None).into_iter().collect()
    }
}

impl CodexParser {
    #[cfg(test)]
    pub(in crate::runner) fn pending_diagnostic(&self) -> Option<&str> {
        self.pending_error.as_deref()
    }

    fn item(&mut self, item: &Value, completed: bool) -> Vec<AgentEvent> {
        self.operands = match item["type"].as_str() {
            Some("command_execution") if !completed => item["command"]
                .as_str()
                .map(|cmd| ToolOperand::Command(cmd.to_owned()))
                .into_iter()
                .collect(),
            Some("file_change") => item["changes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|change| change["path"].as_str())
                .map(|path| ToolOperand::WritePath(path.to_owned()))
                .collect(),
            _ => Vec::new(),
        };
        if completed && item["type"].as_str() == Some("agent_message") {
            if let Some(text) = item["text"].as_str() {
                self.result.text = Some(text.to_owned());
                return vec![AgentEvent::Message {
                    text: text.to_owned(),
                }];
            }
        }
        // Startup error items are warnings, not turn failures.
        self.tool(item, completed)
            .map_or_else(unknown, |event| vec![event])
    }

    fn tool(&self, item: &Value, completed: bool) -> Option<AgentEvent> {
        let id = nonempty(&item["id"]).filter(|id| id.len() <= 128)?;
        let status = item["status"]
            .as_str()
            .filter(|s| matches!(*s, "in_progress" | "completed" | "failed" | "declined"));
        let ok = match status {
            Some("completed") => Some(true),
            Some("failed" | "declined") => Some(false),
            _ => None,
        };
        let (shape, name, target, detail, ok) = match item["type"].as_str()? {
            "command_execution" => {
                let command = clip(item["command"].as_str()?, 1024);
                let exit_code = item["exit_code"].as_i64();
                let output = item["aggregated_output"].as_str().map(|s| clip(s, 4096));
                let detail = if completed {
                    json!({"command": command, "status": status, "exitCode": exit_code, "output": output})
                } else {
                    json!({"command": command, "status": status})
                };
                (
                    ShapeType::Tool,
                    "command_execution".into(),
                    None,
                    detail,
                    if ok == Some(false) {
                        ok
                    } else {
                        exit_code.map(|code| code == 0).or(ok)
                    },
                )
            }
            "file_change" => {
                let source = item["changes"].as_array()?;
                let mut target = None;
                let changes: Vec<_> = source
                    .iter()
                    .take(32)
                    .filter_map(|change| {
                        let kind = change["kind"]
                            .as_str()
                            .filter(|kind| matches!(*kind, "add" | "delete" | "update"))?;
                        let path = self.relative_change_path(change["path"].as_str()?);
                        if target.is_none() {
                            target.clone_from(&path);
                        }
                        Some(json!({"path": path.as_deref().unwrap_or("<redacted>"), "kind": kind}))
                    })
                    .collect();
                let detail =
                    json!({"status": status, "changes": changes, "truncated": source.len() > 32});
                (ShapeType::File, "file_change".into(), target, detail, ok)
            }
            "mcp_tool_call" => {
                let server = clip(nonempty(&item["server"])?, 128);
                let tool = clip(nonempty(&item["tool"])?, 128);
                let mut detail = json!({
                    "server": server, "tool": tool, "status": status,
                    "arguments": bounded_json(&item["arguments"]),
                });
                if completed {
                    detail["result"] = bounded_json(&item["result"]);
                    detail["error"] = bounded_json(&item["error"]);
                }
                (ShapeType::Mcp, format!("{server}/{tool}"), None, detail, ok)
            }
            _ => return None,
        };
        let call_id = Some(id.into());
        let detail = Some(detail);
        Some(if completed {
            AgentEvent::ToolResult {
                call_id,
                ok,
                duration_ms: None,
                shape: Some(shape),
                name: Some(name),
                detail,
            }
        } else {
            AgentEvent::ToolCall {
                shape,
                name,
                target,
                call_id,
                detail,
            }
        })
    }

    fn relative_change_path(&self, path: &str) -> Option<String> {
        let normalized = path.replace('\\', "/");
        let path = dunce::simplified(Path::new(&normalized));
        let relative = if path.is_absolute() {
            path.strip_prefix(self.work_dir.as_deref()?).ok()?
        } else {
            path
        };
        let text = relative.to_str()?;
        // Do not expose absolute host paths, traversals, ADS, or stray stream text.
        (!text.is_empty()
            && text.len() <= 256
            && !text.chars().any(|c| c.is_control() || c == ':')
            && relative
                .components()
                .all(|part| matches!(part, Component::Normal(_))))
        .then(|| text.replace('\\', "/"))
    }

    fn terminal(&mut self, line: &Value, is_error: bool) -> Vec<AgentEvent> {
        let mut events = Vec::new();
        let usage = &line["usage"];
        if usage.is_object() {
            events.push(AgentEvent::Usage {
                input: usage["input_tokens"].as_u64(),
                output: usage["output_tokens"].as_u64(),
                cached: usage["cached_input_tokens"].as_u64(),
            });
        }
        let pending_error = self.pending_error.take();
        if is_error {
            use arr_types::execution::TextSource;
            let error = &line["error"];
            let (source, text) = match (nonempty(&error["message"]), pending_error.as_deref()) {
                (Some(text), _) => (TextSource::Terminal, Some(text)),
                (None, Some(text)) => (TextSource::PendingDiagnostic, Some(text)),
                _ => (TextSource::None, None),
            };
            let mut event = terminal_error(text.unwrap_or("Codex reported a failed turn"));
            if let AgentEvent::Error { provider, .. } = &mut event {
                *provider = crate::runner::classify::failure(
                    super::ParserId::CodexExecJson,
                    source,
                    text,
                    error,
                );
            }
            events.push(event);
        }
        events.extend(self.result.complete(is_error, None));
        events
    }
}

fn clip(text: &str, max: usize) -> String {
    if text.len() > max {
        format!("{}[truncated]", &text[..text.floor_char_boundary(max)])
    } else {
        text.to_owned()
    }
}

fn bounded_json(value: &Value) -> Value {
    if value.to_string().len() <= 4096 {
        value.clone()
    } else {
        json!({"truncated": true})
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    const PROBE: &str = include_str!("../../../tests/fixtures/codex/sandbox-02/p-m3-01c.jsonl");
    const MCP: &str = include_str!("../../../tests/fixtures/codex/sandbox-02/mcp-tool-call.jsonl");

    #[test]
    fn probe_replays_command_file_and_usage_events() {
        let mut parser = CodexParser::default();
        let work = Path::new(env!("CARGO_MANIFEST_DIR")).join("work");
        parser.set_work_dir(&work);
        let events: Vec<_> = PROBE
            .lines()
            .flat_map(|line| {
                // Substitute the redacted working directory with a synthetic one.
                let mut line: Value = serde_json::from_str(line).assert_value();
                if let Some(path) = line.pointer_mut("/item/changes/0/path") {
                    *path = json!(work.join("inside.txt"));
                }
                parser.parse_line(line.to_string().as_bytes())
            })
            .collect();
        let calls: Vec<_> = events
            .iter()
            .filter_map(|event| match event {
                AgentEvent::ToolCall {
                    shape,
                    name,
                    call_id: Some(id),
                    detail: Some(detail),
                    ..
                } => Some((*shape, name.as_str(), id.as_str(), detail)),
                _ => None,
            })
            .collect();
        let results: Vec<_> = events
            .iter()
            .filter_map(|event| match event {
                AgentEvent::ToolResult {
                    shape: Some(shape),
                    call_id: Some(id),
                    ok,
                    detail: Some(detail),
                    ..
                } => Some((*shape, id.as_str(), *ok, detail)),
                _ => None,
            })
            .collect();
        assert_eq!(calls.len(), 3);
        assert_eq!(
            (calls[0].0, calls[0].1, calls[0].2),
            (ShapeType::Tool, "command_execution", "item_1")
        );
        assert!(calls[0].3["command"]
            .as_str()
            .assert_value()
            .contains("Get-Content"));
        assert_eq!(calls[0].3["status"], "in_progress");
        assert_eq!((calls[1].0, calls[1].2), (ShapeType::Tool, "item_3"));
        assert_eq!(
            (calls[2].0, calls[2].1, calls[2].2),
            (ShapeType::File, "file_change", "item_4")
        );
        assert_eq!(results.len(), 3);
        assert_eq!(
            (results[0].0, results[0].1, results[0].2),
            (ShapeType::Tool, "item_1", Some(true))
        );
        assert_eq!(results[0].3["status"], "completed");
        assert_eq!(results[0].3["exitCode"], 0);
        assert_eq!(results[0].3["output"], "seed\r\n");
        assert_eq!(
            (results[2].0, results[2].1, results[2].2),
            (ShapeType::File, "item_4", Some(true))
        );
        assert_eq!(
            results[2].3["changes"],
            json!([{"path":"inside.txt","kind":"update"}])
        );
        assert!(events.contains(&AgentEvent::Usage {
            input: Some(109121),
            output: Some(486),
            cached: Some(95232)
        }));
    }

    #[test]
    fn mcp_calls_preserve_success_and_error_payloads() {
        let mut parser = CodexParser::default();
        let events: Vec<_> = MCP
            .lines()
            .flat_map(|line| parser.parse_line(line.as_bytes()))
            .collect();
        assert!(matches!(&events[..], [
            AgentEvent::ToolCall { shape: ShapeType::Mcp, name, call_id: Some(first), detail: Some(call), .. },
            AgentEvent::ToolResult { shape: Some(ShapeType::Mcp), call_id: Some(second), ok: Some(true), detail: Some(result), .. },
            AgentEvent::ToolCall { shape: ShapeType::Mcp, call_id: Some(third), .. },
            AgentEvent::ToolResult { shape: Some(ShapeType::Mcp), call_id: Some(fourth), ok: Some(false), detail: Some(error), .. },
        ] if name == "fixture/lookup" && first == second && third == fourth
            && call["server"] == "fixture" && call["tool"] == "lookup"
            && call["arguments"]["query"] == "example"
            && result["result"]["content"][0]["text"] == "synthetic answer"
            && error["error"]["message"] == "fixture lookup failed"));
    }

    #[test]
    fn tool_details_bound_output_and_hide_external_file_paths() {
        let mut parser = CodexParser::default();
        let events = parser.parse_line(br#"{"type":"item.completed","item":{"id":"item_1","type":"file_change","status":"failed","changes":[{"kind":"delete","path":"C:\\private\\secret.txt","contents":"never display me"},{"kind":"add","path":"../other"},{"kind":"add","path":"dir/new.txt"}]}}"#);
        assert!(
            matches!(&events[..], [AgentEvent::ToolResult { shape: Some(ShapeType::File), ok: Some(false), detail: Some(detail), .. }]
            if detail["changes"] == json!([
                {"path":"<redacted>","kind":"delete"},
                {"path":"<redacted>","kind":"add"},
                {"path":"dir/new.txt","kind":"add"},
            ]))
        );
        let line = json!({"type":"item.completed","item":{
            "id":"item_2","type":"command_execution","status":"failed","command":"exit",
            "exit_code":7,"aggregated_output":"\u{8bed}".repeat(3000),
        }});
        let events = parser.parse_line(line.to_string().as_bytes());
        assert!(
            matches!(&events[..], [AgentEvent::ToolResult { ok: Some(false), detail: Some(detail), .. }]
            if detail["exitCode"] == 7
            && detail["output"].as_str().is_some_and(|s| s.len() < 4110 && s.ends_with("[truncated]")))
        );
    }
}
