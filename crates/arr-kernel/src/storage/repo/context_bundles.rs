use arr_kernel_api::context::{incomplete, ContextManifest, RETENTION_MS};
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;

use super::{bind_count, encode_json, read_json, read_tag, require_changed};
use crate::{
    clock::now_utc_ms,
    error::AppError,
    storage::{db::db_error, Storage},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferState {
    Sending,
    Committed,
    Failed,
}

impl TransferState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Sending => "sending",
            Self::Committed => "committed",
            Self::Failed => "failed",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct BundleTransfer {
    pub acked: Vec<bool>,
    pub state: TransferState,
}

impl Storage {
    pub(crate) async fn remember_context_bundle(
        &self,
        manifest: &ContextManifest,
        run_id: Option<&str>,
    ) -> Result<(), AppError> {
        let total = manifest
            .entries
            .iter()
            .try_fold(0u64, |n, entry| n.checked_add(entry.size))
            .ok_or_else(incomplete)?;
        let count = manifest.chunk_sizes()?.len() as i64;
        let total = bind_count(total)?;
        let json = encode_json(manifest)?;
        let id = manifest.bundle_id.clone();
        let run_id = run_id.map(str::to_owned);
        self.write(move |conn| {
            let now = now_utc_ms();
            let rows = conn.execute(
                "INSERT INTO context_bundles(id,run_id,manifest_json,total_bytes,chunk_count,created_at,expires_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)
                 ON CONFLICT(id) DO UPDATE SET expires_at=excluded.expires_at
                 WHERE manifest_json=excluded.manifest_json",
                params![id, run_id, json, total, count, now, now.saturating_add(RETENTION_MS)],
            ).map_err(db_error)?;
            require_changed(rows, "Context bundle")
        }).await
    }

    pub async fn context_bundle(&self, id: &str) -> Result<Option<ContextManifest>, AppError> {
        let id = id.to_owned();
        self.read(move |conn| {
            conn.query_row(
                "SELECT manifest_json FROM context_bundles WHERE id=?1",
                [id],
                |row| read_json(row, 0),
            )
            .optional()
            .map_err(db_error)
        })
        .await
    }

    pub(crate) async fn save_bundle_transfer(
        &self,
        bundle_id: &str,
        device_id: &str,
        acked: &[bool],
        state: TransferState,
    ) -> Result<(), AppError> {
        if state == TransferState::Committed && acked.contains(&false) {
            return Err(incomplete());
        }
        let id = bundle_id.to_owned();
        let device = device_id.to_owned();
        let count = acked.len() as i64;
        let json = encode_json(&acked)?;
        self.write(move |conn| {
            let changed = conn.execute(
                "INSERT INTO bundle_transfers(bundle_id,device_id,acked_json,state,updated_at)
                 SELECT id,?2,?3,?4,?5 FROM context_bundles WHERE id=?1 AND chunk_count=?6
                 ON CONFLICT(bundle_id,device_id) DO UPDATE SET
                   acked_json=excluded.acked_json,state=excluded.state,updated_at=excluded.updated_at",
                params![id, device, json, state.as_str(), now_utc_ms(), count],
            ).map_err(db_error)?;
            require_changed(changed, "Context transfer")
        }).await
    }

    pub async fn bundle_transfer(
        &self,
        bundle_id: &str,
        device_id: &str,
    ) -> Result<Option<BundleTransfer>, AppError> {
        let id = bundle_id.to_owned();
        let device = device_id.to_owned();
        self.read(move |conn| {
            conn.query_row(
                "SELECT acked_json,state FROM bundle_transfers WHERE bundle_id=?1 AND device_id=?2",
                params![id, device],
                |row| {
                    Ok(BundleTransfer {
                        acked: read_json(row, 0)?,
                        state: read_tag(row, 1)?,
                    })
                },
            )
            .optional()
            .map_err(db_error)
        })
        .await
    }
}
