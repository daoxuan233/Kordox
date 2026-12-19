use std::cell::Cell;

use arr_kernel_api::{
    ActorContext, ActorKind, ApprovalGuard, AuditOutcome, Authorization, Channel, ConfirmGate,
    ConfirmReason, DispatchClaim, GuardedAction, Tier, COMPANION_ADMIN, SELF_SCOPED,
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{
    confirm,
    grants::{forbidden, Grants},
};
use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::NetworkLevel,
    storage::repo::approval_audit::{append, append_log, db_error, encode_tag, AuditEntry},
};

/// Only the desktop transport creates this actor. IPC request bodies never supply grants or identity.
pub fn desktop_owner() -> ActorContext {
    ActorContext::desktop()
}

#[derive(Clone, Copy)]
pub enum DispatchMode {
    PlanOnly,
    SandboxWrite,
    Race { seats: u32 },
    Direct,
}

#[derive(Clone, Copy)]
pub enum CompanionAdmin {
    Pair,
    UpdateGrants,
    Revoke,
    RevokeAll,
    Gateway,
    SelfRevoke,
    PushRegister,
    WebAuthnRegister,
}

impl CompanionAdmin {
    fn descriptor(self) -> (&'static str, &'static str, Tier, Option<ConfirmReason>) {
        let name = match self {
            Self::Pair => "companion.admin.pair",
            Self::UpdateGrants => "companion.admin.update_grants",
            Self::Revoke => "companion.admin.revoke",
            Self::RevokeAll => "companion.admin.revoke_all",
            Self::Gateway => "companion.admin.gateway",
            Self::SelfRevoke => "companion.self.revoke",
            Self::PushRegister => "companion.self.push_register",
            Self::WebAuthnRegister => "companion.self.webauthn_register",
        };
        match self {
            Self::SelfRevoke | Self::PushRegister | Self::WebAuthnRegister => {
                (name, SELF_SCOPED, Tier::T1, None)
            }
            _ => (name, COMPANION_ADMIN, Tier::T3, None),
        }
    }
}

#[derive(Clone, Copy)]
pub enum Action {
    CliStateImport,
    OrchestrationDecision(Option<ConfirmReason>),
    DiscardWorktree { snapshot: bool },
    TaskDispatch(DispatchMode),
    ReadOnlyChat,
    RunStop,
    MemoryCandidateResolve,
    BudgetOverride,
    MergeRollback,
    CompanionAdmin(CompanionAdmin),
    LegacyRefCleanup,
    HarvestIntegrity,
    AcceptHarvestFindings { out_of_scope: bool },
    VerifyTrust,
    VerifySkip(bool),
    VerifyModeOverride,
    PolicyChange,
    ConsentChange,
    PlacementConfirm,
    DriversProbe,
    UnverifiedSeatAccept,
    SeatGrantRevoke,
    NetworkAccess(NetworkLevel),
    SandboxMerge { out_of_scope: bool },
    SandboxMergeRecover,
    UnsandboxedWrite,
    TrustRepoHooks,
}

impl Action {
    pub fn descriptor(self, target_id: String) -> GuardedAction {
        self.descriptor_with_budget(target_id, None)
    }

    pub fn descriptor_with_budget(self, target_id: String, budget: Option<u64>) -> GuardedAction {
        use ConfirmReason as R;
        let (name, capability, tier, confirm) = match self {
            Self::CliStateImport => ("cli.state_import", "command_approval", Tier::T3, None),
            Self::OrchestrationDecision(reason) => (
                "decision.resolve",
                "command_approval",
                match reason {
                    Some(R::RunWeakIsolation) => Tier::T3,
                    Some(_) => Tier::T2,
                    None => Tier::T1,
                },
                reason,
            ),
            Self::HarvestIntegrity => ("harvest.integrity", "command_approval", Tier::T2, None),
            Self::VerifyTrust => (
                "verify.trust",
                "command_approval",
                Tier::T2,
                Some(R::VerifyTrust),
            ),
            Self::VerifyModeOverride => {
                ("verify.mode_override", "command_approval", Tier::T1, None)
            }
            Self::VerifySkip(accepted) => (
                "verify.skip",
                "command_approval",
                if accepted { Tier::T2 } else { Tier::T1 },
                accepted.then_some(R::AcceptUnverified),
            ),
            Self::AcceptHarvestFindings { out_of_scope } => (
                "harvest.findings_accepted",
                if out_of_scope {
                    "force_out_of_scope_merge"
                } else {
                    "command_approval"
                },
                if out_of_scope { Tier::T3 } else { Tier::T2 },
                Some(R::HarvestFindings),
            ),
            Self::DiscardWorktree { snapshot } => (
                "worktree.discard",
                if snapshot {
                    "command_approval"
                } else {
                    "discard_without_snapshot"
                },
                Tier::T3,
                Some(R::DiscardWorktree),
            ),
            Self::TaskDispatch(DispatchMode::PlanOnly) => {
                ("orch.start", "command_approval", Tier::T1, None)
            }
            Self::TaskDispatch(DispatchMode::Direct) => (
                "orch.start",
                "direct_write_dispatch",
                Tier::T3,
                Some(R::UnsandboxedWrite),
            ),
            Self::TaskDispatch(DispatchMode::SandboxWrite | DispatchMode::Race { .. }) => (
                "orch.start",
                "command_approval",
                Tier::T2,
                Some(R::TaskDispatch),
            ),
            Self::ReadOnlyChat => ("run.start", "command_approval", Tier::T1, None),
            Self::RunStop => ("run.stop", "command_approval", Tier::T1, None),
            Self::MemoryCandidateResolve => (
                "memory.candidate.resolve",
                "command_approval",
                Tier::T1,
                None,
            ),
            Self::BudgetOverride => (
                "budget.override",
                "budget_override",
                Tier::T2,
                Some(R::BudgetOverride),
            ),
            Self::MergeRollback => (
                "merge.rollback",
                "command_approval",
                Tier::T2,
                Some(R::MergeRollback),
            ),
            Self::CompanionAdmin(admin) => admin.descriptor(),
            Self::LegacyRefCleanup => (
                "legacy_refs.cleanup",
                "discard_without_snapshot",
                Tier::T2,
                Some(R::LegacyRefCleanup),
            ),
            Self::PolicyChange => (
                "policy.update",
                "policy_rule_edit",
                Tier::T2,
                Some(R::PolicyChange),
            ),
            Self::ConsentChange => ("consent.decide", "command_approval", Tier::T1, None),
            Self::PlacementConfirm => (
                "placement.confirm",
                "command_approval",
                Tier::T2,
                Some(R::PlacementConfirm),
            ),
            Self::DriversProbe => ("drivers.probe", "command_approval", Tier::T1, None),
            Self::SeatGrantRevoke => ("seat.revoke", "command_approval", Tier::T1, None),
            Self::NetworkAccess(level) => {
                let tier = match level {
                    NetworkLevel::Off | NetworkLevel::Api => Tier::T1,
                    NetworkLevel::Allowlist => Tier::T2,
                    NetworkLevel::Open => Tier::T3,
                };
                (
                    "seat.network_access",
                    "policy_rule_edit",
                    tier,
                    (tier >= Tier::T2).then_some(R::NetworkAccess),
                )
            }
            Self::UnverifiedSeatAccept => (
                "seat.unverified_accepted",
                "command_approval",
                Tier::T2,
                Some(R::UnverifiedSeat),
            ),
            Self::SandboxMergeRecover => (
                "merge.recover",
                "command_approval",
                Tier::T2,
                Some(R::SandboxMerge),
            ),
            Self::UnsandboxedWrite => (
                "run.unsandboxed_write",
                "command_approval",
                Tier::T2,
                Some(R::UnsandboxedWrite),
            ),
            Self::TrustRepoHooks => (
                "run.allow_repo_hooks",
                "command_approval",
                Tier::T2,
                Some(R::VerifyTrust),
            ),
            Self::SandboxMerge {
                out_of_scope: false,
            } => (
                "merge.apply",
                "command_approval",
                Tier::T2,
                Some(R::SandboxMerge),
            ),
            Self::SandboxMerge { out_of_scope: true } => (
                "merge.apply",
                "force_out_of_scope_merge",
                Tier::T3,
                Some(R::OutOfScopeMerge),
            ),
        };
        GuardedAction {
            name,
            capability,
            tier,
            confirm,
            target_id,
            external_approval_only: false,
            desktop_only: capability == COMPANION_ADMIN
                || confirm == Some(R::RunWeakIsolation)
                || matches!(
                    self,
                    Self::SandboxMergeRecover
                        | Self::CliStateImport
                        | Self::NetworkAccess(_)
                        | Self::PolicyChange
                        | Self::ConsentChange
                        | Self::PlacementConfirm
                        | Self::VerifyTrust
                        | Self::TrustRepoHooks
                        | Self::LegacyRefCleanup
                        | Self::HarvestIntegrity
                ),
            dispatch: match self {
                Self::TaskDispatch(_) => Some(DispatchClaim {
                    budget_tokens: Some(budget.unwrap_or(0)),
                }),
                Self::ReadOnlyChat => Some(DispatchClaim {
                    budget_tokens: None,
                }),
                _ => None,
            },
            confirm_code: tier == Tier::T3 && capability != COMPANION_ADMIN,
            factors: None,
        }
    }
}

#[doc(hidden)]
pub fn check_for_test(
    _: arr_kernel_api::TestOnly,
    db: &Connection,
    actor: &ActorContext,
    action: &GuardedAction,
    project: Option<&str>,
) -> Result<(), AppError> {
    let grants = Grants::load(db, actor, project)?;
    grants.check_grants(actor, action, grants.capabilities())
}

pub(crate) enum AdmissionTarget {
    Session,
    Run,
    Span,
}

impl AdmissionTarget {
    pub(crate) fn project(
        self,
        tx: &Transaction<'_>,
        id: &str,
    ) -> Result<Option<String>, AppError> {
        let query = match self {
            Self::Session => "SELECT project_id FROM sessions WHERE id=?1",
            Self::Run => "SELECT project_id FROM orchestration_runs WHERE id=?1",
            Self::Span => {
                "SELECT s.project_id FROM execution_spans e
                 JOIN sessions s ON s.id=e.session_id WHERE e.id=?1"
            }
        };
        tx.query_row(query, [id], |row| row.get(0))
            .optional()
            .map_err(db_error)
    }
}

#[derive(Clone)]
pub(crate) struct Guard {
    pub actor: ActorContext,
    pub action: GuardedAction,
    authorized: Cell<bool>,
    committing: Cell<bool>,
    regressed: Cell<bool>,
    same_request_webauthn_consumed: Cell<bool>,
}

impl Guard {
    // Rejection metadata only. No capability until the writer derives the actual action.
    pub(crate) fn pending(actor: ActorContext, name: &'static str, target_id: String) -> Self {
        Self {
            actor,
            action: GuardedAction {
                name,
                target_id,
                tier: Tier::T0,
                confirm: None,
                capability: "",
                external_approval_only: true,
                desktop_only: false,
                dispatch: None,
                confirm_code: false,
                factors: None,
            },
            authorized: Cell::new(false),
            committing: Cell::new(false),
            regressed: Cell::new(false),
            same_request_webauthn_consumed: Cell::new(false),
        }
    }

    pub fn new(actor: ActorContext, action: Action, target: String) -> Self {
        Self::with_budget(actor, action, target, None)
    }

    pub(crate) fn with_budget(
        actor: ActorContext,
        action: Action,
        target: String,
        budget: Option<u64>,
    ) -> Self {
        Self {
            actor,
            action: action.descriptor_with_budget(target, budget),
            authorized: Cell::new(false),
            committing: Cell::new(false),
            regressed: Cell::new(false),
            same_request_webauthn_consumed: Cell::new(false),
        }
    }

    /// Both transaction lifetimes are inside the same writer job, even if its IPC caller leaves.
    pub(crate) fn transaction<T>(
        &mut self,
        conn: &mut Connection,
        execute: impl FnOnce(&mut Self, &Transaction<'_>) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        self.authorized.set(false);
        self.committing.set(false);
        self.regressed.set(false);
        self.same_request_webauthn_consumed.set(false);
        let result = (|| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            if self.actor.request_id().is_some_and(|id| {
                id.trim().is_empty() || id.chars().count() > 128 || id.contains('\0')
            }) {
                return Err(AppError::new(
                    ErrorCode::InvalidArgument,
                    "Invalid approval request ID",
                ));
            }
            let value = execute(self, &tx)?;
            if self.authorized.get() && self.committing.get() {
                self.consume_webauthn(&tx)?;
            }
            tx.commit().map_err(db_error)?;
            Ok(value)
        })();
        if let Err(error) = &result {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            if self.regressed.get() {
                self.revoke_regressed(&tx)?;
            }
            let outcome = match error.code {
                ErrorCode::GuardForbidden => AuditOutcome::Forbidden,
                ErrorCode::DecisionStale => AuditOutcome::Stale,
                _ => AuditOutcome::Rejected,
            };
            let detail = if outcome == AuditOutcome::Stale {
                let mut winner = error
                    .detail
                    .clone()
                    .filter(Value::is_object)
                    .unwrap_or_default();
                winner["code"] = json!(error.code);
                winner
            } else if self.action.confirm == Some(ConfirmReason::HarvestFindings) {
                // A failed confirmation returns the preview to the caller, not to the audit log.
                match error.detail.as_ref().and_then(|d| d["reason"].as_str()) {
                    Some(reason) if error.code == ErrorCode::GuardForbidden => {
                        json!({"code": error.code, "reason": reason})
                    }
                    _ => json!({"code": error.code}),
                }
            } else {
                json!({"code": error.code, "detail": error.detail})
            };
            self.append(&tx, outcome, detail)?;
            tx.commit().map_err(db_error)?;
        }
        result
    }

    /// Start and stop still use their existing schedulers. This is admission only:
    /// the scheduler's durable business commit is not part of this transaction.
    pub(crate) async fn admit_scoped(
        self,
        db: &crate::storage::Storage,
        target: AdmissionTarget,
    ) -> Result<(), AppError> {
        db.guarded(self, move |guard, tx| {
            let project = target.project(tx, &guard.action.target_id)?;
            guard.admit(tx, project.as_deref(), &Value::Null, None)
        })
        .await
    }

    pub(crate) fn admit(
        &self,
        tx: &Transaction<'_>,
        project: Option<&str>,
        payload: &Value,
        supplied: Option<&ConfirmGate>,
    ) -> Result<(), AppError> {
        if project.is_none() {
            self.precheck_scope(tx, project)?;
        }
        self.check(tx, project, "Confirm task dispatch", payload, supplied)?;
        let digest = Sha256::new()
            .chain_update(b"kordox.admit_payload.v1\x1f")
            .chain_update(confirm::canonical_json(payload)?)
            .finalize();
        let mut detail = json!({
            "projectId": project,
            "payloadDigest": hex::encode(digest),
            "tier": self.action.tier,
        });
        if let Some(reason) = self.action.confirm {
            detail["confirmReason"] = json!(reason);
        }
        for key in ["maxBudgetTokens", "workflowId", "execution"] {
            if let Some(value) = payload
                .get(key)
                .filter(|value| value.is_boolean() || value.is_number() || value.is_string())
            {
                detail[key] = value.clone();
            }
        }
        self.committing();
        self.append(tx, AuditOutcome::Succeeded, detail)?;
        Ok(())
    }

    pub(super) fn authorized(&self) -> bool {
        self.authorized.get()
    }

    pub(crate) fn precheck_scope(
        &self,
        tx: &Transaction<'_>,
        project: Option<&str>,
    ) -> Result<(), AppError> {
        if self.actor.channel().is_companion() {
            Grants::load(tx, &self.actor, project)?.precheck_scope()?;
        }
        Ok(())
    }

    // A reservation commits before filesystem work. Finalization has no fresh authorization.
    pub(crate) fn committing(&self) {
        self.committing.set(true);
    }

    fn consume_webauthn(&self, tx: &Transaction<'_>) -> Result<(), AppError> {
        if self.same_request_webauthn_consumed.get() {
            return Ok(());
        }
        let (Some(id), Some(evidence)) = (self.actor.device_id(), self.actor.webauthn()) else {
            return Ok(());
        };
        let n = evidence.sign_count;
        let changed = tx
            .execute(
                "UPDATE companion_devices SET webauthn_sign_count=?1
                 WHERE id=?2 AND ?1>0 AND webauthn_sign_count<?1",
                rusqlite::params![n, id],
            )
            .map_err(db_error)?;
        if changed == 0 {
            let current: i64 = tx
                .query_row(
                    "SELECT webauthn_sign_count FROM companion_devices WHERE id=?1",
                    [id],
                    |r| r.get(0),
                )
                .map_err(db_error)?;
            if n != 0 || current != 0 {
                self.regressed.set(true);
                return Err(forbidden("WebAuthnCounterRegressed"));
            }
        }
        Ok(())
    }

    fn revoke_regressed(&self, tx: &Transaction<'_>) -> Result<(), AppError> {
        let id = self.actor.device_id().ok_or_else(|| {
            AppError::new(ErrorCode::DbError, "Missing device for counter regression")
        })?;
        if crate::storage::repo::companion_devices::revoke(
            tx,
            id,
            "counter_regressed",
            now_utc_ms(),
        )? {
            let guard = Guard::pending(
                ActorContext::system(),
                "companion.security.counter_regressed",
                id.into(),
            );
            guard.append(
                tx,
                AuditOutcome::Succeeded,
                json!({"reason": "counter_regressed"}),
            )?;
        }
        Ok(())
    }

    pub(crate) fn authorize(
        &self,
        tx: &Transaction<'_>,
        project: Option<&str>,
    ) -> Result<Authorization, AppError> {
        self.authorize_inner(tx, project, false)
    }

    pub(crate) fn authorize_replay_scope(
        &self,
        tx: &Transaction<'_>,
        project: Option<&str>,
    ) -> Result<Authorization, AppError> {
        self.authorize_inner(tx, project, true)
    }

    fn authorize_inner(
        &self,
        tx: &Transaction<'_>,
        project: Option<&str>,
        replay: bool,
    ) -> Result<Authorization, AppError> {
        if self.action.name == "verify.trust"
            && (self.actor.channel() != Channel::Desktop || self.actor.kind() != ActorKind::User)
        {
            let reason = if self.actor.kind() != ActorKind::User {
                "UserRequired"
            } else {
                "DesktopOnly"
            };
            let mut error = AppError::new(
                ErrorCode::GuardForbidden,
                "Only a desktop user can trust verification",
            );
            error.detail = Some(json!({"reason": reason}));
            return Err(error);
        }
        let grants = Grants::load(tx, &self.actor, project)?;
        // Replay state is private to this grant snapshot. No request field can set it.
        let grants = if replay { grants.for_replay() } else { grants };
        let mut action = self.action.clone();
        action.factors = action
            .factors
            .or_else(|| crate::companion::router::verified_factors(&self.actor))
            .or_else(|| self.actor.test_factors());
        let permit = grants
            .authorize(&self.actor, &action, grants.capabilities())
            .inspect_err(|error| {
                if error
                    .detail
                    .as_ref()
                    .is_some_and(|d| d["reason"] == "WebAuthnCounterRegressed")
                {
                    self.regressed.set(true);
                }
            })?;
        self.authorized.set(!replay);
        self.same_request_webauthn_consumed
            .set(grants.continues_webauthn(&self.actor));
        Ok(permit)
    }

    pub(crate) fn check(
        &self,
        tx: &Transaction<'_>,
        project: Option<&str>,
        summary: &str,
        payload: &Value,
        supplied: Option<&ConfirmGate>,
    ) -> Result<Authorization, AppError> {
        let permit = self.authorize(tx, project)?;
        if let Some(reason) = self.action.confirm {
            confirm::require(reason, self.action.tier, summary, payload, supplied)?;
        }
        Ok(permit)
    }

    pub(crate) fn authorize_replay(
        &self,
        tx: &Transaction<'_>,
        project: Option<&str>,
        summary: &str,
        payload: &Value,
        supplied: Option<&ConfirmGate>,
    ) -> Result<Authorization, AppError> {
        let permit = self.authorize_replay_scope(tx, project)?;
        if let Some(reason) = self.action.confirm {
            confirm::require(reason, self.action.tier, summary, payload, supplied)?;
        }
        Ok(permit)
    }

    pub(crate) fn append(
        &self,
        tx: &Transaction<'_>,
        outcome: AuditOutcome,
        mut detail: Value,
    ) -> Result<i64, AppError> {
        if outcome == AuditOutcome::Succeeded {
            self.committing();
            if self.actor.webauthn().is_some() {
                if let (Some(fields), Some(Value::Object(meta))) = (
                    detail.as_object_mut(),
                    crate::companion::router::verified_audit_meta(&self.actor),
                ) {
                    for (key, value) in meta {
                        fields.entry(key).or_insert(value);
                    }
                }
            }
        }
        append(
            tx,
            &AuditEntry {
                action: self.action.name.into(),
                target_id: self.action.target_id.clone(),
                tier: encode_tag(self.action.tier)?,
                actor_kind: encode_tag(self.actor.kind())?,
                actor_device_id: self.actor.device_id().map(str::to_owned),
                channel: encode_tag(self.actor.channel())?,
                webauthn_used: self.actor.webauthn().is_some(),
                request_id: self.actor.request_id().map(str::to_owned),
                outcome: encode_tag(outcome)?,
                detail,
                occurred_at: now_utc_ms(),
            },
        )
    }

    pub(crate) fn succeeded(
        &self,
        tx: &Transaction<'_>,
        permit: Authorization,
        detail: Value,
        log_action: &str,
        subject: &str,
        log_payload: Value,
    ) -> Result<(), AppError> {
        self.with_log(
            tx,
            permit,
            detail,
            crate::storage::repo::audit_logs::AuditEntry {
                actor: encode_tag(self.actor.kind())?,
                action: log_action.into(),
                subject_type: Some(subject.into()),
                subject_id: Some(self.action.target_id.clone()),
                payload: Some(log_payload),
            },
        )
    }

    pub(crate) fn with_log(
        &self,
        tx: &Transaction<'_>,
        _permit: Authorization,
        detail: Value,
        log: crate::storage::repo::audit_logs::AuditEntry,
    ) -> Result<(), AppError> {
        let seq = self.append(tx, AuditOutcome::Succeeded, detail)?;
        append_log(tx, seq, log)
    }

    pub(crate) fn replayed(
        &self,
        tx: &Transaction<'_>,
        _permit: Authorization,
    ) -> Result<(), AppError> {
        self.append(tx, AuditOutcome::Replayed, json!({}))
            .map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{paths::AppPaths, storage::Storage};
    use arr_kernel_api::{
        companion::PathTag, SessionEvidence, VerifiedCompanion, WebAuthnEvidence,
    };

    #[test]
    fn stale_snapshot_regressions_at_commit() -> Result<(), Box<dyn std::error::Error>> {
        // Both assertions were acceptable at s=0. Commit c=2 first, then bypass
        // preflight in this unit test only to exercise the zero-row CAS directly.
        for n in [0, 1] {
            let dir = tempfile::tempdir()?;
            let base = dir.path();
            let paths = AppPaths {
                data_dir: base.into(),
                db_path: base.join("db"),
                log_dir: base.join("log"),
                config_dir: base.join("config"),
                aliases_path: base.join("aliases.json"),
                temp_dir: base.join("temp"),
                sandbox_work_dir: base.join("work"),
            };
            drop(Storage::init(&paths)?);
            let mut conn = Connection::open(&paths.db_path)?;
            conn.execute_batch(
                "INSERT INTO companion_devices
                 (id,display_name,pubkey,fingerprint,created_at,webauthn_sign_count)
                 VALUES ('phone','original','key','fp',1,2);",
            )?;
            let actor = ActorContext::companion_for_test(VerifiedCompanion {
                device_id: "phone".into(),
                request_id: "counter".into(),
                sig: "sig".into(),
                session: SessionEvidence {
                    session_id: [1; 16],
                    path: PathTag::Lan,
                },
                webauthn: Some(WebAuthnEvidence {
                    challenge: [0; 32],
                    cred_id_sha256: [1; 32],
                    sign_count: n,
                }),
            });
            let mut guard = Guard::new(actor, Action::MergeRollback, "merge".into());
            let error = guard
                .transaction(&mut conn, |guard, tx| {
                    tx.execute(
                        "UPDATE companion_devices SET display_name='rolled back'",
                        [],
                    )
                    .map_err(db_error)?;
                    guard.consume_webauthn(tx)
                })
                .err()
                .ok_or("stale counter committed")?;
            assert_eq!(error.code, ErrorCode::GuardForbidden);
            assert_eq!(
                error.detail,
                Some(json!({"reason":"WebAuthnCounterRegressed"}))
            );
            let db = Connection::open(&paths.db_path)?;
            assert!(db.query_row(
                "SELECT display_name='original' AND webauthn_sign_count=2
                    AND revoked_at IS NOT NULL AND revoke_reason='counter_regressed'
                    AND (SELECT revocation_epoch FROM companion_settings)=1
                    AND (SELECT count(*) FROM approval_audit WHERE action='companion.security.counter_regressed')=1
                    AND (SELECT count(*) FROM approval_audit WHERE outcome='forbidden')=1
                 FROM companion_devices WHERE id='phone'",
                [],
                |r| r.get::<_, bool>(0),
            )?);
        }
        Ok(())
    }
}
