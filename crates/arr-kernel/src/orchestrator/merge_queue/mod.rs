//! The queue is rebuilt from SQLite. Git refs are a repairable mirror.
mod batch;
pub(crate) mod bisect;
pub(crate) mod checkout;
mod integrate;
pub(crate) mod mediate;
pub(crate) mod model;
pub(crate) mod scheduler;

use arr_kernel_api::{AppError, ErrorCode};
use rusqlite::Transaction;

use model::{EnqueueGate, EntryId, GateBasis, QueueId};

pub(crate) fn invalid(message: &'static str) -> AppError {
    AppError::new(ErrorCode::InvalidArgument, message)
}

// B11 replaces this with the attempt-scoped Contract Bus lookup in this transaction.
fn enqueue_gate(
    _tx: &Transaction<'_>,
    _run_id: &str,
    _task_card_id: &str,
    _attempt: u32,
) -> EnqueueGate {
    match crate::runs::contract_bus::enqueue_gate(_tx, _run_id, _task_card_id, _attempt) {
        EnqueueGate::Open(GateBasis::ContractBusAbsent) => {
            EnqueueGate::Closed(model::GateReason::Missing)
        }
        gate => gate,
    }
}

fn on_segment_failed(queue_id: &QueueId, segment: &[EntryId]) {
    tracing::debug!(%queue_id, entries=segment.len(), "Scheduling merge bisection");
    bisect::WAKE.notify_waiters();
}
