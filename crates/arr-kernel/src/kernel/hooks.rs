use std::{collections::HashMap, sync::Arc, time::Duration};

use arr_kernel_api::{DecisionSpec, ErrorCode, Hook, HookCtx, HookOutcome, HookPoint};
use serde_json::Value;
use tokio::time::{timeout_at, Instant};

pub const MAX_HOOK_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Default)]
pub struct HookRegistry {
    points: HashMap<HookPoint, Vec<Entry>>,
    pub(crate) contracts: crate::runs::contract_bus::Bindings,
    pub(crate) memory: std::sync::OnceLock<crate::orchestrator::memory::Services>,
}

// The composition root pairs each RunService with its own kernel. Weak keys
// avoid keeping either the execution services or a stopped kernel alive.
type ReviewBinding = (
    std::sync::Weak<crate::sandbox::FilesystemSandboxStore>,
    std::sync::Weak<HookRegistry>,
);
static REVIEW_HOOKS: std::sync::Mutex<Vec<ReviewBinding>> = std::sync::Mutex::new(Vec::new());

#[derive(Clone)]
struct Entry {
    priority: i32,
    timeout: Duration,
    hook: Arc<dyn Hook>,
}

pub struct HookEvaluation {
    pub outcome: HookOutcome,
    /// Hook proposals in execution order, kept separate from the kernel's decision.
    pub amendments: Vec<Value>,
}

impl HookRegistry {
    pub fn bind_reviews(self: &Arc<Self>, runs: &crate::runs::RunService) {
        let mut bindings = REVIEW_HOOKS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let key = Arc::downgrade(&runs.sandbox);
        bindings.retain(|(k, _)| k.strong_count() > 0 && !k.ptr_eq(&key));
        bindings.push((key, Arc::downgrade(self)));
    }

    pub(crate) fn reviews(runs: &crate::runs::RunService) -> Option<Arc<Self>> {
        let key = Arc::downgrade(&runs.sandbox);
        REVIEW_HOOKS
            .lock()
            .ok()?
            .iter()
            .find(|(k, _)| k.ptr_eq(&key))?
            .1
            .upgrade()
    }

    pub(crate) async fn smdp(&self, ctx: HookCtx<'_>) -> Option<Value> {
        let hook = self
            .points
            .get(&ctx.point())?
            .iter()
            .find(|e| e.hook.id() == "smdp")?;
        match hook.call(ctx, true).await {
            HookOutcome::Amend(data) => Some(data),
            _ => None,
        }
    }

    pub(crate) fn has_hooks(&self, point: HookPoint) -> bool {
        self.points
            .get(&point)
            .is_some_and(|hooks| !hooks.is_empty())
    }

    pub(crate) fn registered(&self, point: HookPoint, id: &str) -> bool {
        self.points
            .get(&point)
            .is_some_and(|hooks| hooks.iter().any(|entry| entry.hook.id() == id))
    }

    pub fn register(
        &mut self,
        point: HookPoint,
        priority: i32,
        timeout: Duration,
        hook: Arc<dyn Hook>,
    ) {
        let entries = self.points.entry(point).or_default();
        let index = entries.partition_point(|entry| entry.priority <= priority);
        entries.insert(
            index,
            Entry {
                priority,
                timeout: timeout.min(MAX_HOOK_TIMEOUT),
                hook,
            },
        );
    }

    /// Evaluate against the kernel's own outcome (including `on_exhausted` at the gate).
    /// The first outcome wins ties; amendments do not overwrite a stricter outcome.
    pub async fn run(&self, ctx: HookCtx<'_>, initial: HookOutcome) -> HookEvaluation {
        let mut evaluation = HookEvaluation {
            outcome: initial,
            amendments: Vec::new(),
        };
        let point = ctx.point();
        let amend_only = matches!(
            point,
            HookPoint::OnGateExhausted
                | HookPoint::ScoreSeats
                | HookPoint::AfterHarvest
                | HookPoint::AfterDecision
                | HookPoint::BeforeReviewPrompt
                | HookPoint::OnReviewVerdict
        ) || matches!(
            ctx,
            HookCtx::BeforeDispatch {
                task_card_id: Some(_),
                ..
            }
        );
        for entry in self.points.get(&point).into_iter().flatten() {
            let outcome = entry.call(ctx, amend_only).await;
            if let HookOutcome::Amend(value) = &outcome {
                if point == HookPoint::BeforeDispatch
                    && amend_only
                    && dispatch_amend(value).is_none()
                {
                    tracing::warn!(
                        hook = entry.hook.id(),
                        "Ignoring malformed BeforeDispatch amendment"
                    );
                    continue;
                }
                evaluation.amendments.push(value.clone());
            }
            if severity(&outcome) > severity(&evaluation.outcome) {
                evaluation.outcome = outcome;
            }
        }
        evaluation
    }
}

pub(crate) fn dispatch_amend(
    value: &Value,
) -> Option<arr_kernel_api::contracts::ContractNoticeSummary> {
    let append = &value["contextAppend"];
    if value.as_object()?.len() != 1
        || append.as_object()?.len() != 3
        || append["kind"] != "contract_notice"
    {
        return None;
    }
    let ids = append["noticeIds"].as_array()?;
    let text = append["text"].as_str()?;
    if ids.is_empty() || text.len() > 4096 || text.trim().is_empty() {
        return None;
    }
    let mut unique = std::collections::HashSet::new();
    let notice_ids = ids
        .iter()
        .map(|v| {
            v.as_str()
                .filter(|id| !id.is_empty() && unique.insert(*id))
                .map(str::to_owned)
        })
        .collect::<Option<Vec<_>>>()?;
    Some(arr_kernel_api::contracts::ContractNoticeSummary {
        notice_ids,
        text: text.into(),
    })
}

impl Entry {
    async fn call(&self, mut ctx: HookCtx<'_>, amend_only: bool) -> HookOutcome {
        let hook = self.hook.id();
        let point = ctx.point();
        let failed = |code, reason| {
            if amend_only {
                tracing::warn!(
                    hook,
                    ?point,
                    ?code,
                    "Ignoring failure at amend-only hook point"
                );
                HookOutcome::Continue
            } else {
                decision(code, reason)
            }
        };
        let timed_out = || failed(ErrorCode::ProcessTimeout, format!("Hook {hook} timed out"));
        if self.timeout.is_zero() {
            return timed_out();
        }
        let deadline = Instant::now() + self.timeout;
        match timeout_at(deadline, self.hook.call(&mut ctx)).await {
            // Async cancellation is cooperative. Never accept a late result, even if its poll blocked.
            Ok(_) if Instant::now() >= deadline => timed_out(),
            Err(_) => timed_out(),
            Ok(Err(error)) => failed(error.code, format!("Hook {hook} failed: {error}")),
            Ok(Ok(outcome)) => {
                if amend_only && !matches!(outcome, HookOutcome::Continue | HookOutcome::Amend(_)) {
                    tracing::warn!(hook, ?point, "Ignoring unauthorized hook outcome");
                    HookOutcome::Continue
                } else {
                    outcome
                }
            }
        }
    }
}

fn decision(code: ErrorCode, reason: String) -> HookOutcome {
    HookOutcome::RequireDecision(DecisionSpec { code, reason })
}

fn severity(outcome: &HookOutcome) -> u8 {
    match outcome {
        HookOutcome::Continue => 0,
        HookOutcome::Amend(_) => 1,
        HookOutcome::RetryWithFeedback { .. } => 2,
        HookOutcome::RequireDecision(_) => 3,
        HookOutcome::Block { .. } => 4,
    }
}

#[cfg(test)]
mod tests {
    use std::{
        future::pending,
        sync::{Mutex, PoisonError},
    };

    use arr_kernel_api::AppError;
    use serde_json::json;

    use super::*;

    struct Fixed(Result<HookOutcome, AppError>);

    #[async_trait::async_trait]
    impl Hook for Fixed {
        fn id(&self) -> &'static str {
            "test.fixed"
        }

        async fn call(&self, _ctx: &mut HookCtx<'_>) -> Result<HookOutcome, AppError> {
            self.0.clone()
        }
    }

    fn dispatch() -> HookCtx<'static> {
        HookCtx::BeforeDispatch {
            run_id: "run",
            step_id: "step",
            task_card_id: None,
        }
    }

    fn retry() -> HookOutcome {
        HookOutcome::RetryWithFeedback {
            feedback: "fix the issue".into(),
            max_attempts: 1,
        }
    }

    fn block() -> HookOutcome {
        HookOutcome::Block {
            code: ErrorCode::UnsafeArgument,
            reason: "policy blocks the operation".into(),
        }
    }

    #[tokio::test]
    async fn hook_merge_strictest_wins() {
        let outcomes = [
            HookOutcome::Continue,
            HookOutcome::Amend(json!({"note": "extra context"})),
            retry(),
            decision(ErrorCode::InvalidArgument, "needs review".into()),
            block(),
        ];
        for pair in outcomes.windows(2) {
            for order in [[0, 1], [1, 0]] {
                let mut hooks = HookRegistry::default();
                for i in order {
                    hooks.register(
                        dispatch().point(),
                        0,
                        MAX_HOOK_TIMEOUT,
                        Arc::new(Fixed(Ok(pair[i].clone()))),
                    );
                }
                assert_eq!(
                    hooks.run(dispatch(), HookOutcome::Continue).await.outcome,
                    pair[1]
                );
            }
        }
    }

    struct Recorder(&'static str, Arc<Mutex<Vec<&'static str>>>);

    #[tokio::test]
    async fn after_harvest_only_appends_findings() {
        let mut hooks = HookRegistry::default();
        let context = HookCtx::AfterHarvest {
            run_id: "run",
            task_card_id: "card",
            card_worktree_id: "checkout",
            base_sha: "base",
            harvest_sha: "harvest",
        };
        let finding = json!({"checkId":"write_scope"});
        for outcome in [retry(), block(), HookOutcome::Amend(finding.clone())] {
            hooks.register(
                context.point(),
                0,
                MAX_HOOK_TIMEOUT,
                Arc::new(Fixed(Ok(outcome))),
            );
        }
        let rejected = block();
        let evaluation = hooks.run(context, rejected.clone()).await;
        assert_eq!(evaluation.outcome, rejected);
        assert_eq!(
            evaluation.amendments.as_slice(),
            std::slice::from_ref(&finding)
        );
        let evaluation = hooks.run(context, HookOutcome::Continue).await;
        assert_eq!(evaluation.outcome, HookOutcome::Amend(finding));
    }

    #[async_trait::async_trait]
    impl Hook for Recorder {
        fn id(&self) -> &'static str {
            self.0
        }

        async fn call(&self, _ctx: &mut HookCtx<'_>) -> Result<HookOutcome, AppError> {
            self.1
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(self.0);
            Ok(HookOutcome::Continue)
        }
    }

    #[tokio::test]
    async fn hooks_execute_by_priority_stably() {
        let mut hooks = HookRegistry::default();
        let order = Arc::new(Mutex::new(Vec::new()));
        for (point, priority, id) in [
            (HookPoint::BeforeDispatch, 20, "later"),
            (HookPoint::BeforeDispatch, -1, "tie-first"),
            (HookPoint::AfterSpan, -1, "wrong point"),
            (HookPoint::BeforeDispatch, -5, "first"),
            (HookPoint::BeforeDispatch, -1, "tie-second"),
        ] {
            hooks.register(
                point,
                priority,
                MAX_HOOK_TIMEOUT,
                Arc::new(Recorder(id, order.clone())),
            );
        }
        hooks.run(dispatch(), HookOutcome::Continue).await;
        assert_eq!(
            *order.lock().unwrap_or_else(PoisonError::into_inner),
            ["first", "tie-first", "tie-second", "later"]
        );
    }

    #[tokio::test]
    async fn hook_error_becomes_require_decision() {
        let mut hooks = HookRegistry::default();
        let ctx = dispatch();
        hooks.register(
            ctx.point(),
            0,
            MAX_HOOK_TIMEOUT,
            Arc::new(Fixed(Err(AppError::new(
                ErrorCode::InvalidArgument,
                "failure",
            )))),
        );
        let result = hooks.run(ctx, HookOutcome::Continue).await;
        assert!(
            matches!(result.outcome, HookOutcome::RequireDecision(spec) if spec.code == ErrorCode::InvalidArgument)
        );
        assert_eq!(hooks.run(ctx, block()).await.outcome, block());
    }

    struct Hanging;

    #[async_trait::async_trait]
    impl Hook for Hanging {
        fn id(&self) -> &'static str {
            "test.hanging"
        }

        async fn call(&self, _ctx: &mut HookCtx<'_>) -> Result<HookOutcome, AppError> {
            pending().await
        }
    }

    #[tokio::test]
    async fn hook_timeout_becomes_require_decision() {
        let ctx = dispatch();
        for timeout in [Duration::from_millis(5), Duration::ZERO] {
            let mut hooks = HookRegistry::default();
            hooks.register(ctx.point(), 0, timeout, Arc::new(Hanging));
            let result = hooks.run(ctx, HookOutcome::Continue).await;
            assert!(
                matches!(result.outcome, HookOutcome::RequireDecision(spec) if spec.code == ErrorCode::ProcessTimeout)
            );
        }
    }

    #[test]
    fn hook_registration_caps_timeout() {
        let mut hooks = HookRegistry::default();
        hooks.register(dispatch().point(), 0, Duration::MAX, Arc::new(Hanging));
        assert_eq!(
            hooks.points[&dispatch().point()][0].timeout,
            MAX_HOOK_TIMEOUT
        );
    }

    async fn assert_amend_only(ctx: HookCtx<'_>) {
        let mut hooks = HookRegistry::default();
        let note = json!({ "note": "verification context" });
        for outcome in [
            block(),
            decision(ErrorCode::InvalidArgument, "not allowed".into()),
            retry(),
            HookOutcome::Continue,
        ] {
            hooks.register(
                ctx.point(),
                0,
                MAX_HOOK_TIMEOUT,
                Arc::new(Fixed(Ok(outcome))),
            );
        }
        hooks.register(
            ctx.point(),
            0,
            MAX_HOOK_TIMEOUT,
            Arc::new(Fixed(Err(AppError::new(
                ErrorCode::InvalidArgument,
                "failure",
            )))),
        );
        hooks.register(ctx.point(), 0, Duration::from_millis(5), Arc::new(Hanging));
        hooks.register(
            ctx.point(),
            0,
            Duration::ZERO,
            Arc::new(Fixed(Ok(HookOutcome::Amend(json!("must not run"))))),
        );
        for initial in [HookOutcome::Continue, retry()] {
            let evaluation = hooks.run(ctx, initial.clone()).await;
            assert_eq!(evaluation.outcome, initial);
            assert!(evaluation.amendments.is_empty());
        }
        hooks.register(
            ctx.point(),
            0,
            MAX_HOOK_TIMEOUT,
            Arc::new(Fixed(Ok(HookOutcome::Amend(note.clone())))),
        );
        assert_eq!(
            hooks.run(ctx, HookOutcome::Continue).await.outcome,
            HookOutcome::Amend(note.clone())
        );
        for initial in [
            retry(),
            decision(ErrorCode::InvalidArgument, "kernel decision".into()),
            block(),
        ] {
            let evaluation = hooks.run(ctx, initial.clone()).await;
            assert_eq!(evaluation.outcome, initial);
            assert_eq!(
                evaluation.amendments.as_slice(),
                std::slice::from_ref(&note)
            );
        }
    }

    #[tokio::test]
    async fn gate_exhausted_hook_amend_only() {
        assert_amend_only(HookCtx::OnGateExhausted {
            run_id: "run",
            gate_id: "gate",
        })
        .await;
    }

    #[tokio::test]
    async fn score_seats_hook_amend_only() {
        assert_amend_only(HookCtx::ScoreSeats {
            run_id: "run",
            candidates: &[],
            review_pairs: &[],
            config: &Default::default(),
        })
        .await;
    }
}
