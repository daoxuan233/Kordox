use arr_kernel_api::{AppError, ErrorCode, KernelEvent};
use arr_types::{evidence::EvidenceBundleV1, jcs::canonical_json};
use serde_json::json;

use super::{assemble, repo, KernelEventSink, Sql, Storage};
use crate::{
    clock::now_utc_ms,
    ids::new_id,
    orchestrator::events::{Kind, Writer},
    runs::RunService,
    storage::repo::{evidence::EvidenceIndex, merge_queue, run_event_blobs},
};

pub(super) fn canonical(bundle: &EvidenceBundleV1) -> Result<String, AppError> {
    let invalid = || AppError::new(ErrorCode::DbError, "Invalid evidence payload");
    let value = serde_json::to_value(bundle).map_err(|_| invalid())?;
    canonical_json(&value).map_err(|_| invalid())
}

impl Storage {
    /// Producer only. Replays return the original index, never a new snapshot.
    #[doc(hidden)]
    pub async fn seal_evidence(
        &self,
        batch_id: &str,
        runs: &RunService,
        sink: &KernelEventSink,
    ) -> Result<Option<EvidenceIndex>, AppError> {
        let verifier = runs.verifier.clone();
        let id = batch_id.to_owned();
        let (index, created) = merge_queue::write(self, move |tx| {
            if let Some(index) = repo::for_batch(tx, &id).db()? {
                return Ok((Some(index), false));
            }
            let Some((anchor, subject)) = repo::batch(tx, &id).db()? else {
                return Ok((None, false));
            };
            let now = now_utc_ms();
            let bundle = assemble::bundle(tx, subject, verifier.as_ref(), now).db()?;
            let body = canonical(&bundle)?;
            let index = EvidenceIndex {
                id: new_id(),
                sha256: run_event_blobs::put(tx, &anchor, body.as_bytes())?,
                anchor_run_id: anchor,
                bytes: body.len() as u32, // put enforces the 8 MiB bound
            };
            repo::insert(tx, &index, &id, bundle.adversarial.is_some(), now).db()?;
            Writer::new(tx, &index.anchor_run_id, now)?
                .ok_or_else(|| AppError::new(ErrorCode::DbError, "Missing evidence event writer"))?
                .append(
                    Kind::EvidenceSealed,
                    json!({"bundleId":index.id,"batchId":id,"sha256":index.sha256,"bytes":index.bytes}),
                    Some(&format!("evidence.sealed:{id}")),
                )?;
            Ok((Some(index), true))
        }).await?;

        if let (Some(sealed), true) = (&index, created) {
            let event = KernelEvent::EvidenceSealed {
                anchor_run_id: sealed.anchor_run_id.clone(),
                batch_id: batch_id.to_owned(),
                bundle_id: sealed.id.clone(),
                sha256: sealed.sha256.clone(),
            };
            if let Err(error) = sink.publish(event).await {
                tracing::warn!(code = ?error.code, "Evidence notification failed after commit");
            }
        }
        Ok(index)
    }
}
