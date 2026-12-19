use std::{
    collections::BTreeMap,
    sync::{Arc, OnceLock},
};

use arr_kernel_api::{ActorContext, AuditOutcome, ConfirmGate, ConfirmReason, Tier};
use serde::Serialize;
use serde_json::{json, Value};

use crate::{
    approval::{
        confirm,
        guard::Guard,
        service::{current_policy, run_guarded, PlacementRequest},
    },
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    runner::contract::{ResolvedInvocation, RunnerKind},
    storage::{repo::turns::TurnRecord, Storage},
};

use super::{is_placement_error, PlacementRule, PolicyEngine};

#[derive(Clone, Default)]
pub(crate) struct PlacementContext {
    approved: Option<Arc<ApprovedPlacements>>,
}

#[derive(Clone)]
struct ApprovedPlacements {
    targets: BTreeMap<TargetKey, PlacementRule>,
    scope: Option<PlacementScope>,
}

#[derive(Clone)]
struct PlacementScope {
    project_id: String,
    run_id: Option<String>,
    card_key: Option<String>,
    turn_id: String,
    sequence: u64,
}

impl PlacementContext {
    pub(crate) fn bind_run(
        mut self,
        project_id: String,
        run_id: Option<String>,
        card_key: Option<String>,
        turn_id: String,
        sequence: u64,
    ) -> Self {
        if let Some(approved) = &mut self.approved {
            Arc::make_mut(approved).scope = Some(PlacementScope {
                project_id,
                run_id,
                card_key,
                turn_id,
                sequence,
            });
        }
        self
    }

    pub(crate) fn for_card(
        policy: &PolicyEngine,
        target: PlacementTarget<'_>,
        project_id: String,
        run_id: String,
        card_key: String,
        turn: &TurnRecord,
    ) -> Result<Self, AppError> {
        let rule = policy
            .confirm_rule(target)?
            .ok_or_else(|| mismatch("rule_changed", None))?;
        Ok(Self {
            approved: Some(Arc::new(ApprovedPlacements {
                targets: BTreeMap::from([(target.into(), rule.clone())]),
                scope: None,
            })),
        }
        .bind_run(
            project_id,
            Some(run_id),
            Some(card_key),
            turn.id.clone(),
            turn.seq,
        ))
    }

    pub(crate) fn check_card(&self, key: &str) -> Result<(), AppError> {
        if self
            .approved
            .as_ref()
            .and_then(|a| a.scope.as_ref())
            .and_then(|scope| scope.card_key.as_deref())
            .is_some_and(|card| card != key)
        {
            return Err(mismatch("card_changed", None));
        }
        Ok(())
    }

    pub(crate) fn check_scope(
        &self,
        project_id: &str,
        run_id: Option<&str>,
        turn: &TurnRecord,
    ) -> Result<(), AppError> {
        if self.approved.as_ref().is_some_and(|approved| {
            approved.scope.as_ref().is_none_or(|scope| {
                scope.project_id != project_id
                    || scope.run_id.as_deref() != run_id
                    || scope.turn_id != turn.id
                    || scope.sequence != turn.seq
            })
        }) {
            return Err(mismatch("scope_changed", None));
        }
        Ok(())
    }

    pub(crate) fn check_span_turn(&self, turn_id: &str) -> Result<(), AppError> {
        if self.approved.as_ref().is_some_and(|approved| {
            approved
                .scope
                .as_ref()
                .is_none_or(|scope| scope.turn_id != turn_id)
        }) {
            return Err(mismatch("scope_changed", None));
        }
        Ok(())
    }

    pub(crate) fn check(
        &self,
        policy: &PolicyEngine,
        target: PlacementTarget<'_>,
    ) -> Result<(), AppError> {
        self.check_rule(policy, target).map(|_| ())
    }

    fn check_rule<'a>(
        &self,
        policy: &'a PolicyEngine,
        target: PlacementTarget<'_>,
    ) -> Result<Option<&'a PlacementRule>, AppError> {
        let rule = policy.confirm_rule(target)?;
        if let Some(rule) = rule {
            if let Some(approved) = &self.approved {
                if approved.targets.get(&target.into()) != Some(rule) {
                    return Err(mismatch("target_changed", Some(&rule.id)));
                }
            } else {
                return Err(PlacementBatch::new(Value::Null, policy, [target]).challenge(0)?);
            }
        }
        Ok(rule)
    }

    pub(crate) async fn audit_result<T>(
        db: &Storage,
        target_id: &str,
        result: Result<T, AppError>,
    ) -> Result<T, AppError> {
        Self::audit_result_as(&ActorContext::desktop(), db, target_id, result).await
    }

    pub(crate) async fn audit_result_as<T>(
        actor: &ActorContext,
        db: &Storage,
        target_id: &str,
        result: Result<T, AppError>,
    ) -> Result<T, AppError> {
        match result {
            Err(error) if is_placement_error(&error) => {
                let rejected = error.clone();
                placement_guard_as(actor, db, target_id.into(), move |_, _| {
                    Err::<(), _>(rejected)
                })
                .await?;
                Err(error)
            }
            result => result,
        }
    }

    pub(crate) async fn dispatch(
        &self,
        db: &Storage,
        policy: &PolicyEngine,
        target: PlacementTarget<'_>,
        target_id: &str,
    ) -> Result<(), AppError> {
        let Some(rule) = Self::audit_result(db, target_id, self.check_rule(policy, target)).await?
        else {
            return Ok(());
        };
        let key = TargetKey::from(target);
        let expected = rule.clone();
        let recorded = self
            .approved
            .as_ref()
            .and_then(|a| a.scope.as_ref())
            .is_some_and(|scope| scope.card_key.is_some());
        let detail = target_summary(&key, rule, false)?;
        let project = self
            .approved
            .as_ref()
            .and_then(|a| a.scope.as_ref())
            .map(|s| s.project_id.clone());
        placement_guard(db, target_id.into(), move |guard, tx| {
            key.revalidate(&current_policy(tx)?, &expected)?;
            guard.authorize(tx, project.as_deref())?;
            if !recorded {
                guard.append(tx, AuditOutcome::Succeeded, detail)?;
            }
            Ok(())
        })
        .await
    }
}

async fn placement_guard<T: Send + 'static>(
    db: &Storage,
    target: String,
    execute: impl FnOnce(&Guard, &rusqlite::Transaction<'_>) -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    placement_guard_as(&ActorContext::desktop(), db, target, execute).await
}

async fn placement_guard_as<T: Send + 'static>(
    actor: &ActorContext,
    db: &Storage,
    target: String,
    execute: impl FnOnce(&Guard, &rusqlite::Transaction<'_>) -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    run_guarded(
        db,
        PlacementRequest(target, actor.clone()),
        move |guard, tx, ()| execute(guard, tx),
    )
    .await
}

// Planning can inspect Confirm routes, but cannot supply authority to a runner.
#[derive(Clone, Copy)]
pub(crate) enum PlacementCheck<'a> {
    Plan,
    Enforce(&'a PlacementContext),
}

impl PlacementCheck<'_> {
    pub(crate) fn check(
        self,
        policy: &PolicyEngine,
        target: PlacementTarget<'_>,
    ) -> Result<(), AppError> {
        match self {
            Self::Plan => policy.confirm_rule(target).map(|_| ()),
            Self::Enforce(context) => context.check(policy, target),
        }
    }
}

#[derive(Clone, Copy)]
pub struct PlacementTarget<'a> {
    pub provider: Option<&'a str>,
    pub executable: &'a str,
    pub model: Option<&'a str>,
    pub device_id: &'a str,
    pub local: bool,
}

impl<'a> PlacementTarget<'a> {
    pub(crate) fn invocation(r: &'a ResolvedInvocation) -> Self {
        Self::new(
            Some(&r.provider),
            &r.executable,
            (!r.cli_model.is_empty()).then_some(&r.cli_model),
            &r.node,
            r.runner == RunnerKind::Local,
        )
    }

    pub const fn new(
        provider: Option<&'a str>,
        executable: &'a str,
        model: Option<&'a str>,
        device_id: &'a str,
        local: bool,
    ) -> Self {
        Self {
            provider,
            executable,
            model,
            device_id,
            local,
        }
    }
}

pub const CONFIRM_WINDOW_MS: i64 = 60_000;

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
struct TargetKey {
    provider: Option<String>,
    executable: String,
    model: Option<String>,
    device_id: String,
    local: bool,
}

impl TargetKey {
    fn revalidate(&self, policy: &PolicyEngine, expected: &PlacementRule) -> Result<(), AppError> {
        let target = PlacementTarget::new(
            self.provider.as_deref(),
            &self.executable,
            self.model.as_deref(),
            &self.device_id,
            self.local,
        );
        if policy.confirm_rule(target)? != Some(expected) {
            return Err(mismatch("rule_changed", Some(&expected.id)));
        }
        Ok(())
    }
}

impl From<PlacementTarget<'_>> for TargetKey {
    fn from(target: PlacementTarget<'_>) -> Self {
        Self {
            provider: target.provider.map(str::to_owned),
            executable: target.executable.into(),
            model: target.model.map(str::to_owned),
            device_id: target.device_id.into(),
            local: target.local,
        }
    }
}

const REASON: ConfirmReason = ConfirmReason::PlacementConfirm;

fn mismatch(diagnostic: &str, rule_id: Option<&str>) -> AppError {
    let mut error = AppError::new(
        ErrorCode::ConfirmDigestMismatch,
        if diagnostic == "expired" {
            "Placement confirmation expired"
        } else {
            "Confirmation no longer matches this placement"
        },
    );
    let mut detail = json!({"reason": REASON, "diagnostic": diagnostic});
    if let Some(id) = rule_id {
        detail["ruleId"] = json!(id);
    }
    error.detail = Some(detail);
    error
}

fn target_summary(
    key: &TargetKey,
    rule: &PlacementRule,
    include_digest: bool,
) -> Result<Value, AppError> {
    let mut summary = json!({
        "ruleId": rule.id, "provider": key.provider, "executable": key.executable,
        "model": key.model, "deviceId": key.device_id, "local": key.local,
    });
    if include_digest {
        summary["digest"] = json!(confirm::issue(REASON, Tier::T2, &summary)?.digest);
    }
    Ok(summary)
}

pub(crate) struct PlacementBatch {
    scope: Value,
    targets: BTreeMap<TargetKey, PlacementRule>,
    policy_updated_at: i64,
}

impl PlacementBatch {
    pub(crate) fn new<'a>(
        scope: Value,
        policy: &PolicyEngine,
        targets: impl IntoIterator<Item = PlacementTarget<'a>>,
    ) -> Self {
        let targets = targets
            .into_iter()
            .filter_map(|target| {
                policy
                    .confirm_rule(target)
                    .ok()
                    .flatten()
                    .map(|rule| (target.into(), rule.clone()))
            })
            .collect();
        Self {
            scope,
            targets,
            policy_updated_at: policy.0.updated_at,
        }
    }

    fn gate(&self, window: u32) -> Result<ConfirmGate, AppError> {
        static NONCE: OnceLock<String> = OnceLock::new();
        let targets: Vec<_> = self
            .targets
            .iter()
            .map(|(target, rule)| json!({"target": target, "rule": rule}))
            .collect();
        let payload = json!({
            "scope": self.scope, "targets": targets, "policyUpdatedAt": self.policy_updated_at,
            "window": window, "nonce": NONCE.get_or_init(crate::ids::new_id),
        });
        let mut gate = confirm::issue(REASON, Tier::T2, &payload)?;
        // Keep the opaque 64-hex wire format. The window prefix is itself
        // covered by the remaining 224 bits of the scope/target digest.
        gate.digest.replace_range(..8, &format!("{window:08x}"));
        Ok(gate)
    }

    fn summaries(&self) -> Result<Vec<Value>, AppError> {
        self.targets
            .iter()
            .map(|(target, rule)| target_summary(target, rule, true))
            .collect()
    }

    pub(super) fn challenge(&self, window: u32) -> Result<AppError, AppError> {
        let gate = self.gate(window)?;
        let summary = if self.targets.len() == 1 {
            self.targets
                .values()
                .next()
                .and_then(|rule| rule.reason.as_deref())
                .filter(|reason| !reason.trim().is_empty())
                .unwrap_or("Confirm execution on the selected device")
        } else {
            "Confirm execution on the selected placements"
        };
        let mut error = AppError::new(ErrorCode::ConfirmationRequired, summary);
        let mut detail = json!({"reason": REASON, "tier": Tier::T2, "summary": summary,
            "digest": gate.digest, "targets": self.summaries()?});
        if let Some(rule) = self
            .targets
            .values()
            .next()
            .filter(|rule| self.targets.values().all(|other| other.id == rule.id))
        {
            detail["ruleId"] = json!(rule.id);
        }
        error.detail = Some(detail);
        Ok(error)
    }

    pub(super) fn is_empty(&self) -> bool {
        self.targets.is_empty()
    }

    pub(super) fn verify(&self, supplied: Option<&ConfirmGate>, now: i64) -> Result<(), AppError> {
        if self.targets.is_empty() && supplied.is_none() {
            return Ok(());
        }
        let current = current_window(now);
        let Some(gate) = supplied else {
            return Err(self.challenge(current)?);
        };
        let rule_id = self
            .targets
            .values()
            .next()
            .filter(|_| self.targets.len() == 1)
            .map(|rule| rule.id.as_str());
        if !self.targets.is_empty() {
            if let Some(window) = gate
                .digest
                .get(..8)
                .and_then(|prefix| u32::from_str_radix(prefix, 16).ok())
            {
                if self.gate(window)? == *gate {
                    if (current.saturating_sub(1)..=current).contains(&window) {
                        return Ok(());
                    }
                    return Err(self.mismatch("expired", rule_id)?);
                }
            }
        }
        Err(self.mismatch("scope_or_targets_changed", rule_id)?)
    }

    fn mismatch(&self, diagnostic: &str, rule_id: Option<&str>) -> Result<AppError, AppError> {
        let mut error = mismatch(diagnostic, rule_id);
        if let Some(detail) = &mut error.detail {
            detail["targets"] = json!(self.summaries()?);
        }
        Ok(error)
    }

    pub(crate) async fn approve(
        self,
        db: &Storage,
        project_id: Option<&str>,
        audit_target: &str,
        supplied: Option<ConfirmGate>,
        now: i64,
    ) -> Result<PlacementContext, AppError> {
        self.approve_as(
            &ActorContext::desktop(),
            db,
            project_id,
            audit_target,
            supplied,
            now,
        )
        .await
    }

    pub(crate) async fn approve_as(
        self,
        actor: &ActorContext,
        db: &Storage,
        project_id: Option<&str>,
        audit_target: &str,
        supplied: Option<ConfirmGate>,
        now: i64,
    ) -> Result<PlacementContext, AppError> {
        if self.targets.is_empty() && supplied.is_none() {
            return Ok(PlacementContext::default());
        }
        let project = project_id.map(str::to_owned);
        placement_guard_as(actor, db, audit_target.into(), move |guard, tx| {
            let policy = current_policy(tx)?;
            for (key, rule) in &self.targets {
                key.revalidate(&policy, rule)?;
            }
            guard.authorize(tx, project.as_deref())?;
            self.verify(supplied.as_ref(), now)?;
            guard.append(
                tx,
                AuditOutcome::Succeeded,
                json!({"targets": self.summaries()?}),
            )?;
            Ok(PlacementContext {
                approved: Some(Arc::new(ApprovedPlacements {
                    targets: self.targets,
                    scope: None,
                })),
            })
        })
        .await
    }

    pub(crate) async fn require_discovered(
        &self,
        db: &Storage,
        audit_target: &str,
        model: Option<&str>,
    ) -> Result<(), AppError> {
        let mut error = self.challenge(current_window(now_utc_ms()))?;
        if let Some(detail) = &mut error.detail {
            detail["retryModel"] = json!(model);
        }
        placement_guard(db, audit_target.into(), move |guard, tx| {
            guard.authorize(tx, None)?;
            Err(error)
        })
        .await
    }
}

fn current_window(now: i64) -> u32 {
    u32::try_from(now.div_euclid(CONFIRM_WINDOW_MS)).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::{
        DeviceScope, PlacementEffect, PlacementSelector, PolicyPresetId, PolicyProfile,
        PolicyRules, RuleOrigin,
    };

    #[test]
    fn placement_challenge_is_target_scoped_and_expires() -> Result<(), Box<dyn std::error::Error>>
    {
        let policy = PolicyEngine::new(PolicyProfile {
            id: PolicyPresetId::Custom,
            active: true,
            rules: PolicyRules {
                placement_rules: vec![PlacementRule {
                    id: "remote-review".into(),
                    enabled: true,
                    selector: PlacementSelector {
                        provider: None,
                        executable: None,
                        model: None,
                        device_scope: DeviceScope::Remote,
                    },
                    effect: PlacementEffect::Confirm,
                    origin: RuleOrigin::User,
                    reason: None,
                }],
                ..PolicyRules::default()
            },
            passthrough_allowlist: BTreeMap::new(),
            updated_at: 1,
        });
        let target = PlacementTarget::new(Some("custom"), "review", Some("v1"), "paired", false);
        let second = PlacementTarget {
            executable: "plan",
            ..target
        };
        let changed = PlacementTarget {
            model: Some("v2"),
            ..target
        };
        let scope = json!({"projectId":"project-a","runId":"run-a","sequence":"1"});
        let batch = PlacementBatch::new(scope.clone(), &policy, [target, second]);
        let issued = 5 * CONFIRM_WINDOW_MS;
        let error = batch
            .verify(None, issued)
            .err()
            .ok_or("missing challenge")?;
        assert_eq!(error.code, ErrorCode::ConfirmationRequired);
        let detail = error.detail.ok_or("missing detail")?;
        assert_eq!(detail["targets"].as_array().map(Vec::len), Some(2));
        let gate: ConfirmGate = serde_json::from_value(detail)?;
        assert_eq!(gate.reason, ConfirmReason::PlacementConfirm);
        PlacementBatch::new(scope.clone(), &policy, [second, target, target])
            .verify(Some(&gate), issued + CONFIRM_WINDOW_MS)?;
        for (batch, now, diagnostic) in [
            (
                PlacementBatch::new(scope.clone(), &policy, [target, second]),
                issued + 3 * CONFIRM_WINDOW_MS,
                "expired",
            ),
            (
                PlacementBatch::new(scope.clone(), &policy, [changed, second]),
                issued,
                "scope_or_targets_changed",
            ),
            (
                PlacementBatch::new(
                    json!({"projectId":"project-b","runId":"run-a","sequence":"1"}),
                    &policy,
                    [target, second],
                ),
                issued,
                "scope_or_targets_changed",
            ),
        ] {
            let error = batch
                .verify(Some(&gate), now)
                .err()
                .ok_or("batch replayed")?;
            assert_eq!(error.code, ErrorCode::ConfirmDigestMismatch);
            assert_eq!(
                error.detail.ok_or("missing diagnostic")?["diagnostic"],
                diagnostic
            );
        }
        let approved = PlacementContext {
            approved: Some(Arc::new(ApprovedPlacements {
                targets: batch.targets,
                scope: None,
            })),
        }
        .bind_run(
            "project-a".into(),
            Some("run-a".into()),
            None,
            "turn-a".into(),
            2,
        );
        let mut turn = TurnRecord {
            id: "turn-a".into(),
            session_id: "session".into(),
            seq: 2,
            user_prompt: String::new(),
            refs: vec![],
            reply_text: None,
            reply_span_id: None,
            created_at: issued,
        };
        approved.check_scope("project-a", Some("run-a"), &turn)?;
        approved.check(&policy, target)?;
        approved.check(&policy, second)?;
        assert!(approved.check(&policy, changed).is_err());
        assert!(approved
            .check_scope("project-b", Some("run-a"), &turn)
            .is_err());
        assert!(approved
            .check_scope("project-a", Some("run-b"), &turn)
            .is_err());
        turn.seq += 1;
        assert!(approved
            .check_scope("project-a", Some("run-a"), &turn)
            .is_err());
        Ok(())
    }
}
