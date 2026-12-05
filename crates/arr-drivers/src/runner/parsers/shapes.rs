use serde_json::Value;

use crate::runner::contract::{ParserCapabilities as SpanCapabilities, ShapeType};

/// Parser support, independent of which fields were present in an individual run.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ParserCapabilities {
    /// The frozen capability flags persisted with the span and exposed via IPC.
    pub span: SpanCapabilities,
    pub has_tool_events: bool,
    pub has_remote_task: bool,
}

impl ParserCapabilities {
    pub const fn has_structured_usage(&self) -> bool {
        self.span.usage
    }
}

/// Emitted agy write tools verified in stream-json captures, not init.tools.
pub const AGY_WRITE_TOOL_NAMES: &[&str] = &["write_file", "edit_file"];

pub(super) fn agy_tool(name: &str, parameters: &Value) -> (ShapeType, Option<String>) {
    // Both observed write tools report their target as Path.
    let shape = if AGY_WRITE_TOOL_NAMES.contains(&name) {
        ShapeType::File
    } else {
        ShapeType::Tool
    };
    let key = if name == "run_command" {
        "CommandLine"
    } else {
        "Path"
    };
    (shape, super::nonempty(&parameters[key]).map(str::to_owned))
}
