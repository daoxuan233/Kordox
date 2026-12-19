use crate::{ids::SpanId, runner::contract::ParserId, types::TranscriptStream};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, fmt, path::PathBuf};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum FailureClass {
    RateLimited,
    QuotaExhausted,
    AuthExpired,
    ProviderUnavailable,
    ContextOverflow,
    SandboxDenied,
    Timeout,
    Cancelled,
    ToolError,
    Unknown,
}

impl From<FailureClass> for Value {
    fn from(class: FailureClass) -> Self {
        use FailureClass::*;

        Self::from(match class {
            RateLimited => "rate_limited",
            QuotaExhausted => "quota_exhausted",
            AuthExpired => "auth_expired",
            ProviderUnavailable => "provider_unavailable",
            ContextOverflow => "context_overflow",
            SandboxDenied => "sandbox_denied",
            Timeout => "timeout",
            Cancelled => "cancelled",
            ToolError => "tool_error",
            Unknown => "unknown",
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum QuotaWindow {
    Daily,
    Weekly,
    Monthly,
}

impl QuotaWindow {
    pub fn from_wire(text: &str) -> Option<Self> {
        match text {
            "daily" => Some(Self::Daily),
            "weekly" => Some(Self::Weekly),
            "monthly" => Some(Self::Monthly),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TextSource {
    Terminal,
    PendingDiagnostic,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FailureOrigin {
    pub parser: ParserId,
    pub parser_version: u16,
    pub record: String,
    pub text_source: TextSource,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ProviderFailure {
    pub origin: FailureOrigin,
    pub http_status: Option<u16>,
    pub provider_code: Option<String>,
    pub retry_after_ms: Option<i64>,
    pub reset_at_ms: Option<i64>,
    pub window: Option<QuotaWindow>,
    pub rule_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Classification {
    pub class: FailureClass,
    pub retry_after_ms: Option<i64>,
    pub reset_at_ms: Option<i64>,
    pub window: Option<QuotaWindow>,
    pub rule_id: Option<&'static str>,
}

impl Classification {
    pub const UNKNOWN: Self = Self {
        class: FailureClass::Unknown,
        retry_after_ms: None,
        reset_at_ms: None,
        window: None,
        rule_id: None,
    };
}

#[derive(Clone, Copy)]
pub struct Rule {
    pub id: &'static str,
    pub class: FailureClass,
}

impl Rule {
    pub const fn new(id: &'static str, class: FailureClass) -> Self {
        Self { id, class }
    }
}

// Synthetic structured field mappings (v1). A recognized provider code is
// more specific than HTTP status, e.g. quota exhaustion carried in a 429.
pub const CODE_RULES_V1: &[(&str, Rule)] = {
    use FailureClass::*;
    &[
        (
            "rate_limited",
            Rule::new("structured.v1.rate_limited", RateLimited),
        ),
        (
            "quota_exhausted",
            Rule::new("structured.v1.quota_exhausted", QuotaExhausted),
        ),
        (
            "auth_expired",
            Rule::new("structured.v1.auth_expired", AuthExpired),
        ),
        (
            "provider_unavailable",
            Rule::new("structured.v1.unavailable", ProviderUnavailable),
        ),
        (
            "context_length_exceeded",
            Rule::new("structured.v1.context_length", ContextOverflow),
        ),
        (
            "sandbox_denied",
            Rule::new("structured.v1.sandbox_denied", SandboxDenied),
        ),
        ("timeout", Rule::new("structured.v1.timeout", Timeout)),
        ("cancelled", Rule::new("structured.v1.cancelled", Cancelled)),
        (
            "tool_error",
            Rule::new("structured.v1.tool_error", ToolError),
        ),
    ]
};

pub const STATUS_RULES_V1: &[(u16, Rule)] = &[
    (
        401,
        Rule::new("structured.v1.http_401", FailureClass::AuthExpired),
    ),
    (
        429,
        Rule::new("structured.v1.http_429", FailureClass::RateLimited),
    ),
    (
        503,
        Rule::new("structured.v1.http_503", FailureClass::ProviderUnavailable),
    ),
];

fn structured_rule(evidence: &ProviderFailure) -> Option<Rule> {
    evidence
        .provider_code
        .as_deref()
        .and_then(|code| {
            CODE_RULES_V1
                .iter()
                .find_map(|&(key, rule)| (key == code).then_some(rule))
        })
        .or_else(|| {
            let status = evidence.http_status?;
            STATUS_RULES_V1
                .iter()
                .find_map(|&(key, rule)| (key == status).then_some(rule))
        })
}

impl ProviderFailure {
    /// Only normalized, versioned parser evidence is admissible. Never inspect display text.
    pub fn classify(&self, now_ms: i64) -> Classification {
        let origin = &self.origin;
        match (origin.parser, origin.record.as_str(), origin.parser_version) {
            (ParserId::CodexExecJson, "turn.failed", 1)
            | (ParserId::AgyStreamJson, "result", 1) => {}
            _ => return Classification::UNKNOWN,
        }
        let rule = structured_rule(self).or_else(|| {
            let (id, class) = match (origin.parser, self.rule_id.as_deref()?) {
                (ParserId::CodexExecJson, "codex_exec_json.v1.weekly_reset_at") => (
                    "codex_exec_json.v1.weekly_reset_at",
                    FailureClass::QuotaExhausted,
                ),
                (ParserId::CodexExecJson, "codex_exec_json.v1.weekly_reset_in") => (
                    "codex_exec_json.v1.weekly_reset_in",
                    FailureClass::QuotaExhausted,
                ),
                (ParserId::CodexExecJson, "codex_exec_json.v1.retry_after") => {
                    ("codex_exec_json.v1.retry_after", FailureClass::RateLimited)
                }
                (ParserId::AgyStreamJson, "agy_stream_json.v1.retry_after") => {
                    ("agy_stream_json.v1.retry_after", FailureClass::RateLimited)
                }
                _ => return None,
            };
            Some(Rule::new(id, class))
        });
        let Some(rule) = rule else {
            return Classification::UNKNOWN;
        };
        let relative = rule.id == "codex_exec_json.v1.weekly_reset_in";
        Classification {
            class: rule.class,
            retry_after_ms: if relative { None } else { self.retry_after_ms },
            reset_at_ms: if relative {
                self.retry_after_ms.and_then(|ms| now_ms.checked_add(ms))
            } else {
                self.reset_at_ms
            },
            window: self.window,
            rule_id: Some(rule.id),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum ArgTemplate {
    Lit(String),
    Path(PathBuf),
    Runtime(RuntimeSlot),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum RuntimeSlot {
    PromptFile,
    RemoteProject,
    TaskId,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RuntimeArgs {
    // PromptFile uses AgentInvokeRequest::prompt_file as its single source.
    pub remote_project: Option<String>,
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
    Stdin {
        arg_marker: Option<String>,
    },
    /// Legacy declaration: argv accepts a bootstrap pointer, never the body.
    Arg {
        max_bytes: usize,
    },
    FileRef,
}

impl PromptDelivery {
    /// Canonical pointer declaration, wire-compatible with existing exhaustive
    /// DriverSpec consumers. Smaller Arg budgets are checked before selection.
    #[allow(non_upper_case_globals)]
    pub const Pointer: Self = Self::Arg {
        max_bytes: ARGV_POINTER_MAX,
    };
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        provider: Option<ProviderFailure>,
    },
    RemoteJob {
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
    /// Explicit user cancellation may cancel the remote job.
    UserCancel,
    /// A D16 policy violation may also cancel the remote job.
    InterruptGuard,
    Timeout,
    AppShutdown,
}

#[cfg(test)]
mod wire_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn remote_event_and_project_slot_round_trip() -> Result<(), serde_json::Error> {
        let event: AgentEvent = serde_json::from_value(json!({
            "kind": "remoteJob", "taskId": "task-1", "state": "running",
        }))?;
        assert!(matches!(&event, AgentEvent::RemoteJob { task_id, .. } if task_id == "task-1"));
        assert_eq!(serde_json::to_value(event)?["kind"], "remoteJob");
        let slot: RuntimeSlot = serde_json::from_value(json!("RemoteProject"))?;
        assert_eq!(slot, RuntimeSlot::RemoteProject);
        assert_eq!(serde_json::to_value(slot)?, "RemoteProject");
        Ok(())
    }
}

/// Combined UTF-8 byte budget for Kordox-injected argv pointers (AD-14, W4 §1.2).
/// Counts `Pointer` and `Arg` bootstrap text and `FileRef` path arguments. Prompt
/// bodies never go in argv. Executable paths, fixed flags and model arguments,
/// stdin, bundle contents, and MCP responses do not count. Windows command-line
/// limits are separate. Batch fallback still requires an ASCII-safe pointer.
pub const ARGV_POINTER_MAX: usize = 1024;

/// The span file is the original material for a file-only handoff. The first
/// line is written by the request framer, outside all user-controlled sections.
pub const FILE_PROMPT_HEADER: &str = "[FileRef: prompt.txt]\n";

/// Internal launch decision. Local executable and script paths must not cross IPC.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchPlan {
    Direct,
    NodeScript { node: PathBuf, script: PathBuf },
    BatchFallback,
}

/// Path-free label for a launch plan.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum LaunchKind {
    Direct,
    NodeScript,
    BatchFallback,
}

impl LaunchPlan {
    pub fn kind(&self) -> LaunchKind {
        match self {
            Self::Direct => LaunchKind::Direct,
            Self::NodeScript { .. } => LaunchKind::NodeScript,
            Self::BatchFallback => LaunchKind::BatchFallback,
        }
    }
}
