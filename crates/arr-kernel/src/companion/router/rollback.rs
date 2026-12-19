use arr_ccp::wire::{MergeRollbackParams, MergeRollbackResult};
use arr_kernel_api::{ActorContext, ConfirmGate};
use serde_json::{json, Value};

use crate::{
    error::AppError, ipc::dto::MergeRollbackReq, projects::write_lock::ProjectWriteLock,
    sandbox::FilesystemSandboxStore, storage::Storage,
};

pub(super) async fn execute(
    store: FilesystemSandboxStore,
    db: &Storage,
    locks: &ProjectWriteLock,
    actor: ActorContext,
    params: MergeRollbackParams,
    gate: ConfirmGate,
    clock: crate::companion::Clock,
) -> Result<Value, AppError> {
    store
        .rollback_with_clock(
            db,
            locks,
            actor,
            MergeRollbackReq {
                merge_id: params.merge_id,
                expected_post_merge_state: params.expected_post_merge_state,
                idempotency_key: params.idempotency_key,
                confirm: Some(gate),
            },
            clock,
        )
        .await?;
    Ok(json!(MergeRollbackResult {}))
}
