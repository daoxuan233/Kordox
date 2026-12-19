use std::{future::Future, pin::Pin, sync::Arc};

use arr_kernel_api::{
    ActorContext, AppError, Envelope, ErrorCode, EventBus, EventStream, KernelEvent, TopicPattern,
};
use tokio::{runtime::Handle, sync::Notify};

use crate::{clock::now_utc_ms, kernel::InMemoryEventBus};

type Reply = Result<Option<EventStream>, AppError>;
type Dispatch = dyn Fn(BusRequest) -> Pin<Box<dyn Future<Output = Reply> + Send>> + Send + Sync;

/// The host owns the non-Clone bus inside Kernel. Borrow it for just one operation,
/// never across a database transaction or while waiting for the next event.
pub enum BusRequest {
    Subscribe(TopicPattern),
    Publish(Box<Envelope<KernelEvent>>),
}

impl BusRequest {
    pub async fn dispatch(self, bus: &InMemoryEventBus) -> Reply {
        match self {
            Self::Subscribe(pattern) => Ok(Some(bus.subscribe(pattern))),
            Self::Publish(event) => bus.publish(*event).await.map(|_| None),
        }
    }
}

#[derive(Clone)]
pub struct KernelEventSink {
    pub(crate) runtime: Handle,
    dispatch: Arc<Dispatch>,
    pub(super) queue_wake: Arc<Notify>,
}

impl KernelEventSink {
    pub fn new<F, Fut>(runtime: Handle, access: F) -> Self
    where
        F: Fn(BusRequest) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Reply> + Send + 'static,
    {
        Self {
            runtime,
            dispatch: Arc::new(move |request| Box::pin(access(request))),
            queue_wake: Arc::default(),
        }
    }

    /// B14 calls this after committing a batch application. That fact has no
    /// KernelEvent variant; waking the scheduler must not create a projection.
    pub fn notify_batch_applied(&self) {
        self.queue_wake.notify_one();
    }

    pub async fn subscribe(&self, pattern: TopicPattern) -> Result<EventStream, AppError> {
        (self.dispatch)(BusRequest::Subscribe(pattern))
            .await?
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::InvalidArgument,
                    "Kernel event stream unavailable",
                )
            })
    }

    pub async fn publish(&self, payload: KernelEvent) -> Result<(), AppError> {
        use KernelEvent::*;
        let (topic, run) = match &payload {
            MergeEntryQueued { run_id, .. } => ("kernel.merge.queued", Some(run_id)),
            MergeEntryVerified { run_id, .. } => ("kernel.merge.verified", Some(run_id)),
            MergeConflictLocated { run_id, .. } => ("kernel.merge.conflict", Some(run_id)),
            MergeBatchReady { anchor_run_id, .. } => {
                ("kernel.merge.batch_ready", Some(anchor_run_id))
            }
            EvidenceSealed { anchor_run_id, .. } => ("kernel.evidence.sealed", Some(anchor_run_id)),
            ContractDeltaRecorded { run_id, .. } => ("kernel.contract.delta", Some(run_id)),
            RaceScored { run_id, .. } => ("kernel.race.scored", Some(run_id)),
            RaceReportReady { run_id } => ("kernel.race.report", Some(run_id)),
            MemoryCandidatesProposed { run_id, .. } => ("kernel.memory.proposed", Some(run_id)),
            RunStarted { .. }
            | StepDispatched { .. }
            | StepFinished { .. }
            | DecisionOpened { .. }
            | DecisionResolved { .. }
            | SandboxMerged { .. }
            | AuditAppended { .. }
            | Extension { .. } => {
                return Err(AppError::new(
                    ErrorCode::InvalidArgument,
                    "Not a queue-era fact",
                ))
            }
        };
        (self.dispatch)(BusRequest::Publish(Box::new(Envelope {
            topic: topic.into(),
            schema: 1,
            run_id: run.cloned(),
            seq: None,
            idempotency_key: None,
            actor: ActorContext::system(),
            occurred_at: now_utc_ms(),
            payload,
        })))
        .await?;
        Ok(())
    }
}
