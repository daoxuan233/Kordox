#[cfg(test)]
use crate::test_support::AssertValue as _;

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};

use crate::{
    aliases::model::AliasConfig,
    error::{AppError, ErrorCode},
    runner::contract::{AbortReason, ResolvedInvocation, RunnerKind},
};

#[derive(Default)]
pub(super) struct Scheduler {
    pools: Mutex<HashMap<String, Arc<Slots>>>,
    active: Mutex<HashMap<String, Arc<watch::Sender<Phase>>>>,
}

impl Scheduler {
    pub fn slots(
        &self,
        config: &AliasConfig,
        resolved: &ResolvedInvocation,
    ) -> Result<Arc<Slots>, AppError> {
        let (key, limit) = match &resolved.runner {
            kind if *kind == RunnerKind::Local => (
                format!("local:{}", resolved.executable),
                config
                    .executables
                    .get(&resolved.executable)
                    .and_then(|exe| exe.max_concurrent),
            ),
            _ => (
                format!("{}:{}", resolved.runner, resolved.node),
                Some(config.remote_max_concurrent(resolved.runner.as_str(), &resolved.node)),
            ),
        };
        // V-12 bounds validated snapshots; also reject invalid headless input.
        let limit = usize::try_from(limit.unwrap_or(1))
            .ok()
            .filter(|n| (1..=8).contains(n))
            .ok_or_else(|| {
                AppError::new(ErrorCode::ConfigInvalid, "Concurrency is out of range")
            })?;
        let mut pools = lock(&self.pools);
        let slots = pools
            .entry(key)
            .or_insert_with(|| Arc::new(Slots::new(limit)));
        slots.resize(limit);
        Ok(slots.clone())
    }

    pub fn register(self: &Arc<Self>, id: String) -> Registration {
        let phase = Arc::new(watch::Sender::new(Phase::Open));
        lock(&self.active).insert(id.clone(), phase.clone());
        Registration {
            id,
            scheduler: self.clone(),
            phase,
        }
    }

    pub async fn cancel(&self, id: &str) -> Option<Result<(), AppError>> {
        self.stop(id, AbortReason::UserCancel, false).await
    }

    pub async fn stop(
        &self,
        id: &str,
        reason: AbortReason,
        wait_for_finish: bool,
    ) -> Option<Result<(), AppError>> {
        let phase = lock(&self.active).get(id).cloned()?;
        let mut receiver = phase.subscribe();
        let mut accepted = false;
        phase.send_if_modified(|state| match state {
            Phase::Open => {
                accepted = true;
                *state = Phase::Cancelling(reason);
                true
            }
            Phase::Cancelling(_) => {
                accepted = true;
                false
            }
            _ => false,
        });
        if !accepted && !wait_for_finish {
            return Some(Err(inactive()));
        }
        let result = receiver
            .wait_for(|state| matches!(state, Phase::Finished(_)))
            .await;
        Some(match result.as_deref() {
            Ok(Phase::Finished(result)) => result.clone(),
            _ => Err(worker_stopped()),
        })
    }
}

#[derive(Clone)]
enum Phase {
    Open,
    Cancelling(AbortReason),
    Finishing,
    Finished(Result<(), AppError>),
}

pub(super) struct Registration {
    pub id: String,
    scheduler: Arc<Scheduler>,
    phase: Arc<watch::Sender<Phase>>,
}

impl Registration {
    pub async fn cancellation(&self) -> AbortReason {
        let mut rx = self.phase.subscribe();
        let phase = rx.wait_for(|p| matches!(p, Phase::Cancelling(_))).await;
        match phase.as_deref() {
            Ok(Phase::Cancelling(reason)) => *reason,
            _ => AbortReason::AppShutdown,
        }
    }

    pub fn check_cancelled(&self) -> Result<(), AppError> {
        if matches!(*self.phase.borrow(), Phase::Cancelling(_)) {
            Err(cancelled())
        } else {
            Ok(())
        }
    }

    /// Once sealed, the winner of cancellation vs normal/timeout completion
    /// cannot change while the worker drains output and commits the terminal state.
    pub fn seal(&self) -> Option<AbortReason> {
        let mut cancelled = None;
        self.phase.send_if_modified(|state| match state {
            Phase::Open => {
                *state = Phase::Finishing;
                true
            }
            Phase::Cancelling(reason) => {
                cancelled = Some(*reason);
                false
            }
            _ => false,
        });
        cancelled
    }

    pub fn complete(self, result: Result<(), AppError>) {
        self.phase.send_replace(Phase::Finished(result));
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        lock(&self.scheduler.active).remove(&self.id);
        self.phase.send_if_modified(|phase| {
            if matches!(phase, Phase::Finished(_)) {
                return false;
            }
            *phase = Phase::Finished(Err(worker_stopped()));
            true
        });
    }
}

pub(super) fn inactive() -> AppError {
    AppError::new(ErrorCode::RunNotActive, "Span is not active")
}

pub(super) fn cancelled() -> AppError {
    AppError::new(ErrorCode::CancelledByUser, "Cancelled by user")
}

pub(super) fn worker_stopped() -> AppError {
    AppError::new(
        ErrorCode::ProcessSpawnFailed,
        "Run worker stopped unexpectedly",
    )
}

pub(super) struct Slots {
    permits: Arc<Semaphore>,
    capacity: Mutex<Capacity>,
}

struct Capacity {
    limit: usize,
    retire: usize,
}

impl Slots {
    fn new(limit: usize) -> Self {
        Self {
            permits: Arc::new(Semaphore::new(limit)),
            capacity: Mutex::new(Capacity { limit, retire: 0 }),
        }
    }

    fn resize(&self, limit: usize) {
        let mut cap = lock(&self.capacity);
        if limit < cap.limit {
            let shrink = cap.limit - limit;
            cap.retire += shrink - self.permits.forget_permits(shrink);
        } else if limit > cap.limit {
            let grow = limit - cap.limit;
            let restored = grow.min(cap.retire);
            cap.retire -= restored;
            self.permits.add_permits(grow - restored);
        }
        cap.limit = limit;
    }

    pub async fn acquire(self: &Arc<Self>) -> Result<Slot, AppError> {
        loop {
            let permit = self
                .permits
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| worker_stopped())?;
            let mut cap = lock(&self.capacity);
            // A waiter may have been granted a permit before a config reload.
            // Retire excess permits instead of starting over the new limit.
            if cap.retire > 0 {
                cap.retire -= 1;
                permit.forget();
            } else {
                return Ok(Slot {
                    pool: self.clone(),
                    permit: Some(permit),
                });
            }
        }
    }
}

pub(super) struct Slot {
    pool: Arc<Slots>,
    permit: Option<OwnedSemaphorePermit>,
}

impl Drop for Slot {
    fn drop(&mut self) {
        if let Some(permit) = self.permit.take() {
            let mut cap = lock(&self.pool.capacity);
            if cap.retire > 0 {
                cap.retire -= 1;
                permit.forget();
            } else {
                drop(permit);
            }
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::{aliases::validate::load_config, ipc::dto::Role};
    use std::time::Duration;
    use tokio::time::timeout;

    #[tokio::test]
    async fn bridge_slots_are_per_node_and_use_node_then_runner_limits() {
        let (mut config, _) = load_config(include_bytes!("../../../../config/model-aliases.json"))
            .unwrap_or_else(|_| panic!("invalid bundled alias config"));
        let bridge = config.runners.get_mut("mac-bridge").assert_value();
        let script = tempfile::NamedTempFile::new().assert_value();
        bridge
            .options
            .insert("scriptPath".into(), serde_json::json!(script.path()));
        bridge.command = Some(
            std::env::current_exe()
                .assert_value()
                .to_string_lossy()
                .into(),
        );
        bridge.max_concurrent = Some(2);
        config.nodes.get_mut("mac-1").assert_value().max_concurrent = Some(1);
        let scheduler = Scheduler::default();
        let slots = |node| {
            let resolved = config
                .resolve(Role::Claude, None, None, Some(node))
                .assert_value();
            scheduler.slots(&config, &resolved).assert_value()
        };
        let mac1 = slots("mac-1");
        let mac2 = slots("mac-2");
        let first = mac1.acquire().await.assert_value();
        let _second = timeout(Duration::from_secs(1), mac2.acquire())
            .await
            .assert_value()
            .assert_value();
        let _third = mac2.acquire().await.assert_value();
        assert!(timeout(Duration::ZERO, slots("mac-1").acquire())
            .await
            .is_err());
        assert!(timeout(Duration::ZERO, slots("mac-2").acquire())
            .await
            .is_err());
        drop(first);
        assert!(timeout(Duration::from_secs(1), mac1.acquire())
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn resize_does_not_admit_over_the_new_limit_or_strand_waiters() {
        let pool = Arc::new(Slots::new(2));
        let first = pool.acquire().await.assert_value();
        let second = pool.acquire().await.assert_value();
        let next = pool.acquire();
        tokio::pin!(next);
        assert!(timeout(Duration::ZERO, &mut next).await.is_err());
        drop(first); // This wakes the queued acquire but it has not run yet.
        pool.resize(1);
        assert!(timeout(Duration::ZERO, &mut next).await.is_err());
        pool.resize(2);
        let third = timeout(Duration::from_secs(1), next)
            .await
            .assert_value()
            .assert_value();
        drop(second);
        drop(third);
        assert_eq!(pool.permits.available_permits(), 2);
    }
}
