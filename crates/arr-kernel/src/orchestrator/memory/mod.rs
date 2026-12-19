pub(crate) mod candidates;
pub(super) mod capture;
pub(super) mod distill;
mod hits;
pub(crate) mod resolve;
mod retire;
mod sync;

use std::sync::Arc;

use arr_kernel_api::{
    memory::{HardCheckRunner, MemoryRules, CAP_MEMORY_HARD_CHECK, CAP_MEMORY_RULES},
    ActorContext, AppError, ErrorCode,
};
use sha2::{Digest, Sha256};

use super::{EngineInner, OrchestratorEngine};
use crate::{
    ipc::dto::{
        MemoryCandidateResolveReq, MemoryCandidatesListReq, MemoryCandidatesPage,
        MemoryResolveReceipt,
    },
    kernel::{HookRegistry, Kernel},
};

#[derive(Clone)]
pub(crate) struct Services {
    rules: Arc<dyn MemoryRules>,
    hard_check: Option<Arc<dyn HardCheckRunner>>,
}

impl Kernel {
    /// Pin the typed providers to this kernel's execution hooks, never a global service.
    pub fn bind_memory(&self) {
        if let Some(rules) = self
            .capabilities()
            .get(CAP_MEMORY_RULES)
            .and_then(|s| s.downcast_ref::<Arc<dyn MemoryRules>>().cloned())
        {
            let hard_check = self
                .capabilities()
                .get(CAP_MEMORY_HARD_CHECK)
                .and_then(|s| s.downcast_ref::<Arc<dyn HardCheckRunner>>().cloned());
            let _ = self.hooks().memory.set(Services { rules, hard_check });
        }
    }
}

fn providers(engine: &EngineInner) -> Option<Services> {
    HookRegistry::reviews(&engine.runs)?.memory.get().cloned()
}

fn invalid(reason: &str) -> AppError {
    AppError::new(ErrorCode::InvalidArgument, reason)
}

fn sha(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes))
}

impl OrchestratorEngine {
    pub fn start_memory_maintenance(&self) {
        let Some(services) = providers(&self.services) else {
            return;
        };
        let weak = self.handle();
        let mut shutdown = self.services.shutdown.subscribe();
        tokio::spawn(async move {
            let mut ticks = tokio::time::interval(std::time::Duration::from_secs(2));
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut next_daily = 0;
            loop {
                tokio::select! {
                    biased;
                    _ = shutdown.changed() => return,
                    _ = ticks.tick() => {}
                }
                let Some(engine) = weak.upgrade() else { return };
                if engine.is_shutting_down() {
                    return;
                }
                let now = crate::clock::now_utc_ms();
                if let Err(e) = sync::tick(&engine, &services).await {
                    tracing::warn!(code=?e.code, "Memory sync failed");
                }
                if let Err(e) = hits::tick(&engine.db, now).await {
                    tracing::warn!(code=?e.code, "Memory hit scan failed");
                } else if now >= next_daily {
                    match retire::daily(&engine.db, now).await {
                        Ok(()) => next_daily = now + 86_400_000,
                        Err(e) => tracing::warn!(code=?e.code, "Memory retirement scan failed"),
                    }
                }
            }
        });
    }

    pub(crate) fn memory_available(&self) -> bool {
        providers(&self.services).is_some()
    }

    pub async fn memory_candidates_list(
        &self,
        req: MemoryCandidatesListReq,
    ) -> Result<MemoryCandidatesPage, AppError> {
        if req.project_id.trim().is_empty() {
            return Err(invalid("Missing project"));
        }
        candidates::page(
            &self.services.db,
            self.memory_available(),
            vec![req.project_id],
            req.cursor,
            true,
        )
        .await
    }

    pub async fn memory_candidate_resolve(
        &self,
        req: MemoryCandidateResolveReq,
    ) -> Result<MemoryResolveReceipt, AppError> {
        if !self.memory_available() {
            return Err(invalid("Memory module unavailable"));
        }
        let actor = ActorContext::desktop_with_request(req.request_id);
        resolve::resolve_candidate(&self.services.db, actor, req.candidate_id, req.scope, None)
            .await
    }
}
