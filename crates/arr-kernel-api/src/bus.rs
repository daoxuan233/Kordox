use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc;

use crate::{ActorContext, AppError, AuditOutcome, GuardedAction};

/// In-process only. Deserialize the payload and inject the authenticated actor.
/// ```
/// use arr_kernel_api::Envelope;
/// fn decode(e: &Envelope<serde_json::Value>, s: &str) {
///     let _ = serde_json::to_string(e);
///     let _ = serde_json::from_str::<serde_json::Value>(s);
/// }
/// ```
/// ```compile_fail
/// use arr_kernel_api::Envelope;
/// fn decode(e: &Envelope<serde_json::Value>, s: &str) {
///     let _ = serde_json::to_string(e);
///     let _ = serde_json::from_str::<Envelope<serde_json::Value>>(s);
/// }
/// ```
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Envelope<P> {
    pub topic: String,
    pub schema: u16,
    pub run_id: Option<String>,
    pub seq: Option<u64>,
    pub idempotency_key: Option<String>,
    pub actor: ActorContext,
    pub occurred_at: i64,
    pub payload: P,
}

/// Built-in events use `kernel.*` topics and are published after commit.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum KernelEvent {
    RunStarted {
        run_id: String,
    },
    StepDispatched {
        step_id: String,
        span_id: String,
    },
    StepFinished {
        step_id: String,
        span_id: String,
        succeeded: bool,
    },
    DecisionOpened {
        decision_id: String,
    },
    DecisionResolved {
        decision_id: String,
    },
    SandboxMerged {
        merge_id: String,
    },
    AuditAppended {
        seq: i64,
        action: String,
        outcome: AuditOutcome,
    },
    MergeEntryQueued {
        run_id: String,
        queue_id: String,
        entry_id: String,
    },
    MergeEntryVerified {
        run_id: String,
        queue_id: String,
        entry_id: String,
        passed: bool,
    },
    MergeConflictLocated {
        run_id: String,
        queue_id: String,
        bisection_id: String,
        culprit_entry_id: String,
    },
    MergeBatchReady {
        anchor_run_id: String,
        queue_id: String,
        batch_id: String,
        entries: u32,
    },
    EvidenceSealed {
        anchor_run_id: String,
        bundle_id: String,
        batch_id: String,
        sha256: String,
    },
    ContractDeltaRecorded {
        run_id: String,
        task_card_id: String,
        attempt: u32,
        deltas: u32,
        notices: u32,
    },
    RaceScored {
        run_id: String,
        outcome: String,
        winner_entry_id: Option<String>,
    },
    RaceReportReady {
        run_id: String,
    },
    MemoryCandidatesProposed {
        run_id: String,
        capture_id: String,
        candidates: u32,
    },
    /// The bus forwards `mod.<id>.<kind>` extension payloads unchanged.
    Extension {
        module_id: String,
        kind: String,
        payload: Value,
    },
}

/// An exact topic, a dot-delimited subtree (`kernel.run.*`), or all topics (`*`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TopicPattern(String);

impl TopicPattern {
    pub fn new(pattern: impl Into<String>) -> Self {
        Self(pattern.into())
    }

    pub fn matches(&self, topic: &str) -> bool {
        if let Some(prefix) = self.0.strip_suffix(".*") {
            return topic
                .strip_prefix(prefix)
                .and_then(|suffix| suffix.strip_prefix('.'))
                .is_some_and(|suffix| !suffix.is_empty());
        }
        self.0 == "*" || self.0 == topic
    }
}

pub type EventStream = mpsc::Receiver<Envelope<KernelEvent>>;

#[async_trait]
pub trait EventBus: Send + Sync {
    async fn publish(&self, e: Envelope<KernelEvent>) -> Result<u64, AppError>;
    fn subscribe(&self, topic: TopicPattern) -> EventStream;
}

/// Delivery is at least once on successful publication; subscribers must be idempotent.
#[async_trait]
pub trait EventSubscriber: Send + Sync {
    async fn on_event(&self, e: &Envelope<KernelEvent>) -> Result<(), AppError>;
}

/// Opaque kernel-owned scope; the M0 in-memory implementation has no persistent transaction.
pub trait TxScope: Send {}

#[async_trait]
pub trait CommandHandler: Send + Sync {
    fn guarded_action(&self, cmd: &Envelope<Value>) -> Result<GuardedAction, AppError>;
    async fn handle(&self, cmd: Envelope<Value>, tx: &mut dyn TxScope) -> Result<Value, AppError>;
}

#[async_trait]
pub trait CommandBus: Send + Sync {
    async fn dispatch(&self, name: &str, cmd: Envelope<Value>) -> Result<Value, AppError>;
}
