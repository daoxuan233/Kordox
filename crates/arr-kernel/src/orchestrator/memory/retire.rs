use arr_kernel_api::AppError;
use rusqlite::params;
use serde_json::json;

use super::{hits, invalid, providers, sha, sync, OrchestratorEngine};
use crate::{
    clock::now_utc_ms,
    ipc::dto::{MemoryItemReq, MemoryItemView, MemoryRetireReceipt, MemoryRetireSuggestionsReq},
    storage::{
        repo::{approval_audit::db_error, memory},
        Storage,
    },
};

const WINDOW: i64 = 90 * 86_400_000;

pub(super) async fn daily(db: &Storage, now: i64) -> Result<(), AppError> {
    db.write(move |c| memory::mark_suggestions(c, now, now.saturating_sub(WINDOW)))
        .await
}

impl OrchestratorEngine {
    #[doc(hidden)]
    pub async fn memory_maintenance_for_test(
        &self,
        _: arr_kernel_api::TestOnly,
        now: i64,
    ) -> Result<(), AppError> {
        if let Some(services) = providers(&self.services) {
            sync::tick(&self.services, &services).await?;
            hits::tick(&self.services.db, now).await?;
            daily(&self.services.db, now).await?;
        }
        Ok(())
    }

    pub async fn memory_retire_suggestions(
        &self,
        req: MemoryRetireSuggestionsReq,
    ) -> Result<Vec<MemoryItemView>, AppError> {
        if req.project_id.trim().is_empty() {
            return Err(invalid("Missing project"));
        }
        let cutoff = now_utc_ms().saturating_sub(WINDOW);
        self.services
            .db
            .read(move |c| memory::suggestions(c, &req.project_id, cutoff))
            .await
    }

    pub async fn memory_item_retire(
        &self,
        req: MemoryItemReq,
    ) -> Result<MemoryRetireReceipt, AppError> {
        let services =
            providers(&self.services).ok_or_else(|| invalid("Memory module unavailable"))?;
        sync::with_item(&self.services, services, req.item_id, |tx,base,item,rules| {
            if item.kind == "regression_test" {
                return Err(invalid("Regression tests cannot be retired"));
            }
            sync::validate_target(item, rules)?;
            let path = sync::target(base, &item.file_path, false)?;
            let existing = sync::read(&path)?;
            let file_kept = existing.as_ref().is_some_and(|b| sha(b) != item.content_sha256);
            tx.execute(
                "UPDATE repo_memory_items SET state='retired',retired_at=?2,retire_suggested_at=NULL WHERE id=?1",
                params![item.id, now_utc_ms()],
            ).map_err(db_error)?;
            sync::audit(tx, item, "memory.item.retire", json!({"projectId":item.project_id,"fileKept":file_kept}))?;
            if item.kind == "soft_rule" {
                sync::rebuild(tx,base,&item.project_id,rules)?;
            }
            if existing.is_some() && !file_kept {
                let path = sync::target(base,&item.file_path,false)?;
                if sync::read(&path)? != existing {
                    return Err(invalid("Memory file changed during retirement"));
                }
                std::fs::remove_file(path).map_err(|_|invalid("Cannot remove memory rule"))?;
            }
            Ok(MemoryRetireReceipt { item_id:item.id.clone(), file_kept })
        }).await
    }
}
