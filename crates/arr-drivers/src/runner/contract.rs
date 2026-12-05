use arr_cnp::{
    error::AppError,
    ids::{AliasId, ExecutableId, NodeId, ProviderId, SpanId},
    types::{Effort, Role},
};
pub use arr_cnp::{execution::*, RunnerKind, TransportKind};
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, time::Duration};
use tokio::sync::mpsc;
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ParserId {
    AgyStreamJson,
    CodexExecJson,
    ClaudeStreamJson,
    JsonlText,
    PlainText,
    #[serde(rename = "mac-bridge-json")]
    TransportEvents,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AgentInvokeRequest {
    pub span_id: SpanId,
    pub resolved: ResolvedInvocation,
    /// Project root for local runs; span working directory for remote runs.
    pub cwd: PathBuf,
    /// UTF-8 without BOM; streamed through stdin or passed by file reference.
    pub prompt_file: PathBuf,
    pub runtime: RuntimeArgs,
    pub profile: RunProfile,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolvedInvocation {
    pub role: Role,
    pub provider: ProviderId,
    pub alias: AliasId,
    pub effort: Effort,
    pub cli_model: String,
    pub executable: ExecutableId,
    pub runner: RunnerKind,
    pub node: NodeId,
    pub program: PathBuf,
    pub program_kind: ProgramKind,
    /// Resolved templates never contain the prompt body.
    pub args: Vec<ArgTemplate>,
    pub prompt_delivery: PromptDelivery,
    pub prompt_suffix: Option<String>,
    pub env: EnvPlan,
    pub timeout: Duration,
    pub parser: ParserId,
    pub aliases_revision: String,
}

/// Raw output reaches the pump before parsing so it can be archived first.
pub struct AgentEventStream {
    pub handle: ExecutionHandle,
    pub events: mpsc::Receiver<Result<RunnerEvent, AppError>>,
}

pub type EventSink = mpsc::Sender<Result<RunnerEvent, AppError>>;
#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn env_plan_debug_shows_names_not_values() {
        let env = EnvPlan {
            inherit: true,
            remove: vec!["REMOVE_ME".into()],
            set: BTreeMap::from([
                ("EXAMPLE_A".into(), "first-secret-value".into()),
                ("EXAMPLE_B".into(), "second-secret-value".into()),
            ]),
        };
        let debug = format!("{env:?}");
        for value in env.set.values() {
            assert!(!debug.contains(value));
        }
        assert_eq!(
            debug,
            r#"EnvPlan { inherit: true, remove: ["REMOVE_ME"], set: ["EXAMPLE_A", "EXAMPLE_B"] }"#
        );
    }
}
