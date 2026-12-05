use crate::{ids::SpanId, types::TranscriptStream};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fmt, path::PathBuf};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum ArgTemplate {
    Lit(String),
    Path(PathBuf),
    Runtime(RuntimeSlot),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum RuntimeSlot {
    PromptFile,
    BridgeProject,
    TaskId,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RuntimeArgs {
    // PromptFile uses AgentInvokeRequest::prompt_file as its single source.
    pub bridge_project: Option<String>,
    pub task_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum RunProfile {
    #[serde(rename = "readonly-chat")]
    ReadOnlyChat,
    /// Codex local runner only, with cwd in the generated span work directory,
    /// never the project root.
    #[serde(rename = "sandbox-write")]
    SandboxWrite,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ParserCapabilities {
    pub file: bool,
    pub mcp: bool,
    pub skill: bool,
    pub usage: bool,
    pub duration: bool,
}

/// Resolved environment plan. `remove` contains concrete names, not patterns.
/// Logs and meta lines may record environment variable names only, never values.
#[derive(Clone, Serialize, Deserialize, TS)]
pub struct EnvPlan {
    pub inherit: bool,
    /// At resolve time, the built-in minimum strip rules, JSON `envStrip`, and
    /// executable/runner `remove` rules are unioned and matched against the
    /// current process environment case-insensitively. The supervisor removes
    /// the resulting names one at a time without additional pattern matching.
    pub remove: Vec<String>,
    /// Keys must not match `envStrip` (V-18).
    pub set: BTreeMap<String, String>,
}

impl fmt::Debug for EnvPlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let set_keys: Vec<_> = self.set.keys().collect();
        f.debug_struct("EnvPlan")
            .field("inherit", &self.inherit)
            .field("remove", &self.remove)
            .field("set", &set_keys)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum PromptDelivery {
    Stdin { arg_marker: Option<String> },
    Arg { max_bytes: usize },
    FileRef,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ProgramKind {
    Exe,
    Cmd,
    Bat,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ShapeType {
    File,
    Skill,
    Mcp,
    Tool,
    Approval,
    Subtask,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(rename = "AgentEventDto")]
pub enum AgentEvent {
    SessionStarted {
        session_ref: Option<String>,
    },
    TextDelta {
        text: String,
    },
    Message {
        text: String,
    },
    ToolCall {
        shape: ShapeType,
        name: String,
        target: Option<String>,
        call_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "Record<string, unknown>")]
        detail: Option<serde_json::Value>,
    },
    ToolResult {
        call_id: Option<String>,
        ok: Option<bool>,
        duration_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        shape: Option<ShapeType>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "Record<string, unknown>")]
        detail: Option<serde_json::Value>,
    },
    Usage {
        input: Option<u64>,
        output: Option<u64>,
        cached: Option<u64>,
    },
    Result {
        final_text: Option<String>,
        is_error: bool,
        duration_ms: Option<u64>,
    },
    Error {
        code: String,
        message: String,
    },
    RemoteTask {
        task_id: String,
        state: Option<String>,
    },
    Unknown,
    Malformed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ExecutionHandle {
    pub span_id: SpanId,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(tag = "kind", content = "data", rename_all = "camelCase")]
pub enum RunnerEvent {
    Parsed {
        events: Vec<AgentEvent>,
        raw: RawLine,
    },
    RawLine(RawLine),
    Exited(ExitInfo),
    /// Proof of activity without a new output line. Never archived or hashed.
    Heartbeat {
        at: i64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RawLine {
    pub stream: TranscriptStream,
    /// Exact bytes read from the pipe, including a newline if present.
    pub bytes: Vec<u8>,
    pub received_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ExitInfo {
    pub code: Option<i32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum AbortReason {
    /// Explicit user cancellation may cancel the remote task.
    UserCancel,
    /// A D16 policy violation may also cancel the remote task.
    InterruptGuard,
    Timeout,
    AppShutdown,
}
