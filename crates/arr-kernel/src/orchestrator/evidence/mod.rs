mod assemble;
mod render;
mod seal;

use std::time::Duration;

use arr_kernel_api::{AppError, ErrorCode, KernelEvent, TopicPattern};
use arr_types::evidence::{EvidenceBundleV1, EvidenceReportView, SCHEMA};
use tokio::{sync::watch, time};

use super::{kernel_events::KernelEventSink, EngineInner};
use crate::storage::{
    repo::{evidence as repo, merge_queue::Sql, run_event_blobs, settings},
    Storage,
};

impl Storage {
    /// Desktop and CCP share a read snapshot. A missed notification is never
    /// repaired on this path, even when the requested batch is ready.
    pub async fn evidence_report_view(
        &self,
        batch_id: &str,
    ) -> Result<Option<EvidenceReportView>, AppError> {
        let batch_id = batch_id.to_owned();
        self.read(move |conn| {
            let tx = conn.unchecked_transaction().db()?;
            let Some(index) = repo::for_batch(&tx, &batch_id).db()? else {
                return Ok(None);
            };
            let invalid = || AppError::new(ErrorCode::DbError, "Invalid sealed evidence");
            let body = run_event_blobs::get(&tx, &index.anchor_run_id, &index.sha256)?
                .filter(|body| body.len() == index.bytes as usize)
                .ok_or_else(invalid)?;
            let enabled = settings::feature_settings_tx(&tx)?.evidence_report.enabled;
            tx.commit().db()?;
            let bundle: EvidenceBundleV1 = serde_json::from_slice(&body).map_err(|_| invalid())?;
            if bundle.schema != SCHEMA || bundle.subject.batch_id != batch_id {
                return Err(invalid());
            }
            Ok(Some(render::view(&bundle, index.sha256, enabled)))
        })
        .await
    }
}

pub(super) fn start(
    services: &EngineInner,
    sink: KernelEventSink,
    mut shutdown: watch::Receiver<bool>,
) {
    let db = services.db.clone();
    let runs = services.runs.clone();
    sink.runtime.clone().spawn(async move {
        // Tauri installs its managed kernel just after constructing the engine.
        let mut events = loop {
            tokio::select! {
                _ = shutdown.changed() => return,
                stream = sink.subscribe(TopicPattern::new("kernel.merge.batch_ready")) => {
                    if let Ok(stream) = stream { break stream; }
                }
            }
            tokio::select! {
                _ = shutdown.changed() => return,
                _ = time::sleep(Duration::from_millis(100)) => {}
            }
        };
        // The first tick is immediate. A busy event stream must not defer recovery.
        let mut sweep = time::interval(Duration::from_secs(60));
        sweep.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
        loop {
            let batches = tokio::select! {
                _ = shutdown.changed() => return,
                _ = sweep.tick() => match db.read(|conn| repo::pending(conn).db()).await {
                    Ok(ids) => ids,
                    Err(error) => {
                        tracing::warn!(code = ?error.code, "Evidence sweep failed");
                        continue;
                    }
                },
                Some(event) = events.recv() => {
                    let KernelEvent::MergeBatchReady { batch_id, .. } = event.payload else { continue; };
                    vec![batch_id]
                }
            };
            for batch in batches {
                if *shutdown.borrow() { return; }
                if let Err(error) = db.seal_evidence(&batch, &runs, &sink).await {
                    tracing::warn!(code = ?error.code, "Evidence sealing failed");
                }
            }
        }
    });
}
