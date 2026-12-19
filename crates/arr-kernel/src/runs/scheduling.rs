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
        let control = StepControl(lock(&self.active).get(id).cloned()?);
        if !control.request_stop(reason) && !wait_for_finish {
            return Some(Err(inactive()));
        }
        Some(control.finished().await)
    }
}

/// Owned by the attempt, not looked up by ID after a natural exit.
#[derive(Clone)]
pub(crate) struct StepControl(Arc<watch::Sender<Phase>>);

impl StepControl {
    pub(crate) fn request_stop(&self, reason: AbortReason) -> bool {
        let mut accepted = false;
        self.0.send_if_modified(|state| match state {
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
        accepted
    }

    pub(crate) async fn finished(&self) -> Result<(), AppError> {
        let mut receiver = self.0.subscribe();
        let result = receiver
            .wait_for(|state| matches!(state, Phase::Finished(_)))
            .await;
        match result.as_deref() {
            Ok(Phase::Finished(result)) => result.clone(),
            _ => Err(worker_stopped()),
        }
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
    pub fn control(&self) -> StepControl {
        StepControl(self.phase.clone())
    }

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
    use crate::aliases::validate::load_config;
    use std::time::Duration;
    use tokio::time::timeout;

    #[tokio::test]
    async fn remote_slots_are_per_node_and_use_node_then_runner_limits() {
        let (mut config, _) = load_config(include_bytes!(
            "../../../../src-tauri/tests/fixtures/aliases/baseline-v2.0.json"
        ))
        .unwrap_or_else(|issues| panic!("invalid fixture: {}", serde_json::json!(issues)));
        config
            .nodes
            .get_mut("remote-a")
            .assert_value()
            .max_concurrent = Some(1);
        let second = config.nodes.get_mut("remote-b").assert_value();
        second.enabled = true;
        second.agents.push("claude".into());
        config
            .aliases
            .get_mut("opus")
            .assert_value()
            .efforts
            .get_mut("xhigh")
            .assert_value()
            .verified = crate::ipc::dto::VerifiedLevel::Live;
        let scheduler = Scheduler::default();
        let slots = |node| {
            let resolved = config
                .resolve(crate::storage::lane::planner(0), None, None, Some(node))
                .assert_value();
            scheduler.slots(&config, &resolved).assert_value()
        };
        let first_node = slots("remote-a");
        let second_node = slots("remote-b");
        let first = first_node.acquire().await.assert_value();
        let _second = timeout(Duration::from_secs(1), second_node.acquire())
            .await
            .assert_value()
            .assert_value();
        let _third = second_node.acquire().await.assert_value();
        assert!(timeout(Duration::ZERO, slots("remote-a").acquire())
            .await
            .is_err());
        assert!(timeout(Duration::ZERO, slots("remote-b").acquire())
            .await
            .is_err());
        drop(first);
        assert!(timeout(Duration::from_secs(1), first_node.acquire())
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
