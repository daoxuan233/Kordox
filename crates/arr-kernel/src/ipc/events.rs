use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{clock, error::AppError};

use super::dto::{
    AgentEventDto, AliasIssue, CliStatus, NodeStatus, OrchestrationRunView, SessionSummary,
    SpanView, IPC_VERSION,
};

pub const RUN_SPAN: &str = "run:span";
pub const RUN_AGENT_EVENT: &str = "run:agent-event";
pub const RUN_TRANSCRIPT_TICK: &str = "run:transcript-tick";
pub const SESSION_CHANGED: &str = "session:changed";
pub const ALIASES_RELOADED: &str = "aliases:reloaded";
pub const CLI_STATUS: &str = "cli:status";
pub const APP_ERROR: &str = "app:error";
pub const NODE_STATUS: &str = "node:status";
pub const ORCH_RUN: &str = "orch:run";
pub const COMPANION_STATUS: &str = "companion:status";

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EventEnvelope<T> {
    #[ts(type = "1")]
    pub v: u32,
    pub ts: i64,
    pub data: T,
}

impl<T> EventEnvelope<T> {
    pub fn new(data: T) -> Self {
        Self {
            v: IPC_VERSION,
            ts: clock::now_utc_ms(),
            data,
        }
    }
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventPayload {
    pub span_id: String,
    pub source_seq: u64,
    pub event: AgentEventDto,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTickPayload {
    pub span_id: String,
    pub last_seq: u64,
    pub lines: u64,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AliasesReloadedPayload {
    pub ok: bool,
    pub revision: String,
    pub issues: Vec<AliasIssue>,
}

pub type RunSpanEvent = EventEnvelope<SpanView>;
pub type RunAgentEvent = EventEnvelope<AgentEventPayload>;
pub type RunTranscriptTickEvent = EventEnvelope<TranscriptTickPayload>;
pub type SessionChangedEvent = EventEnvelope<SessionSummary>;
pub type AliasesReloadedEvent = EventEnvelope<AliasesReloadedPayload>;
pub type CliStatusEvent = EventEnvelope<Vec<CliStatus>>;
pub type AppErrorEvent = EventEnvelope<AppError>;
pub type NodeStatusEvent = EventEnvelope<Vec<NodeStatus>>;
pub type OrchRunEvent = EventEnvelope<OrchestrationRunView>;
