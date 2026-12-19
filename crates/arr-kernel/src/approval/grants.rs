use arr_kernel_api::{
    ActorContext, ActorKind, ApprovalGuard, Channel, GrantSet, GuardedAction, Tier,
    COMPANION_ADMIN, SELF_SCOPED,
};
use arr_types::SeatRef;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::guard::Action;
use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{NetworkLevel, SeatNetworkView},
    storage::repo::approval_audit::{db_error, encode_tag},
};

pub(super) struct Grants {
    capabilities: GrantSet,
    tier_max: Tier,
    revoked: bool,
    in_scope: bool,
    webauthn_t2: bool,
    guarded_t3: bool,
    project_missing: bool,
    dispatch: bool,
    cap: u64,
    sign_count: i64,
    same_request_webauthn_consumed: bool,
    replay: bool,
}

pub(super) fn forbidden(reason: &str) -> AppError {
    let mut error = AppError::new(ErrorCode::GuardForbidden, "Approval is not permitted");
    error.detail = Some(json!({"reason": reason}));
    error
}

impl Grants {
    pub(super) fn load(
        db: &Connection,
        actor: &ActorContext,
        project: Option<&str>,
    ) -> Result<Self, AppError> {
        if !actor.channel().is_companion() {
            Self::active_project(db, project)?;
        }
        if actor.kind() != ActorKind::User {
            return Err(forbidden("UserRequired"));
        }
        if actor.channel() == Channel::Desktop && actor.device_id().is_none() {
            return Ok(Self {
                capabilities: [
                    "force_out_of_scope_merge",
                    "discard_without_snapshot",
                    "command_approval",
                    "policy_rule_edit",
                    "direct_write_dispatch",
                    "budget_override",
                    COMPANION_ADMIN,
                ]
                .into_iter()
                .map(String::from)
                .collect(),
                tier_max: Tier::T3,
                revoked: false,
                in_scope: true,
                webauthn_t2: false,
                guarded_t3: false,
                project_missing: false,
                dispatch: true,
                cap: 0,
                sign_count: 0,
                same_request_webauthn_consumed: false,
                replay: false,
            });
        }
        if !actor.channel().is_companion() {
            return Err(forbidden("InvalidChannel"));
        }
        let id = actor
            .device_id()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| forbidden("DeviceRequired"))?;
        let (tier, scopes, grants, revoked, webauthn_t2, dispatch, cap, registered, count) = db
            .query_row(
                "SELECT tier_max, scopes_json, grants_json, revoked_at IS NOT NULL,
                    require_webauthn_t2, allow_task_dispatch, max_task_budget_tokens,
                    webauthn_cred IS NOT NULL, webauthn_sign_count
                 FROM companion_devices WHERE id=?1",
                [id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, bool>(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get::<_, i64>(6)?,
                        r.get::<_, bool>(7)?,
                        r.get(8)?,
                    ))
                },
            )
            .optional()
            .map_err(db_error)?
            .ok_or_else(|| forbidden("UnknownDevice"))?;
        let scopes: GrantSet =
            serde_json::from_str(&scopes).map_err(|_| forbidden("InvalidScopes"))?;
        let tier_max = match tier.as_str() {
            "t0" => Tier::T0,
            "t1" => Tier::T1,
            "t2" => Tier::T2,
            "t3_guarded" | "t3_full" => Tier::T3,
            _ => return Err(forbidden("InvalidTier")),
        };
        let in_scope = project.is_some_and(|p| scopes.contains(p));
        if in_scope && !revoked {
            Self::active_project(db, project)?;
        }
        let same_request_webauthn_consumed = match (actor.request_id(), actor.webauthn()) {
            (Some(request), Some(_)) => db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM approval_audit
                     WHERE request_id=?1 AND actor_device_id=?2
                       AND webauthn_used=1 AND outcome='succeeded')",
                    [request, id],
                    |row| row.get(0),
                )
                .map_err(db_error)?,
            _ => false,
        };
        Ok(Self {
            capabilities: serde_json::from_str(&grants).map_err(|_| forbidden("InvalidGrants"))?,
            tier_max: if registered {
                tier_max
            } else {
                tier_max.min(Tier::T1)
            },
            guarded_t3: tier == "t3_guarded",
            revoked,
            webauthn_t2,
            project_missing: project.is_none(),
            in_scope,
            dispatch,
            cap: u64::try_from(cap).map_err(|_| forbidden("InvalidGrants"))?,
            sign_count: count,
            same_request_webauthn_consumed,
            replay: false,
        })
    }

    fn active_project(db: &Connection, project: Option<&str>) -> Result<(), AppError> {
        if let Some(id) = project {
            let present: bool = db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1 AND archived_at IS NULL)",
                    [id],
                    |row| row.get(0),
                )
                .map_err(db_error)?;
            if !present {
                return Err(AppError::new(
                    ErrorCode::NotFound,
                    "Active project not found",
                ));
            }
        }
        Ok(())
    }

    pub(super) fn precheck_scope(&self) -> Result<(), AppError> {
        if self.revoked {
            return Err(forbidden("DeviceRevoked"));
        }
        if !self.in_scope {
            return Err(forbidden("OutsideProjectScope"));
        }
        Ok(())
    }

    pub(super) fn continues_webauthn(&self, actor: &ActorContext) -> bool {
        !self.replay
            && self.same_request_webauthn_consumed
            && actor
                .webauthn()
                .is_some_and(|evidence| i64::from(evidence.sign_count) == self.sign_count)
    }

    pub(super) fn for_replay(mut self) -> Self {
        self.replay = true;
        self
    }

    pub(super) fn capabilities(&self) -> &GrantSet {
        &self.capabilities
    }
}

impl ApprovalGuard for Grants {
    fn check_grants(
        &self,
        actor: &ActorContext,
        action: &GuardedAction,
        grants: &GrantSet,
    ) -> Result<(), AppError> {
        let companion = actor.channel().is_companion();
        if actor.channel() != Channel::Desktop && action.desktop_only {
            return Err(forbidden("DesktopOnly"));
        }
        if action.external_approval_only {
            return Err(forbidden("ExternalApprovalOnlyForbidden"));
        }
        if self.revoked {
            return Err(forbidden("DeviceRevoked"));
        }
        if companion && self.project_missing && action.capability != SELF_SCOPED {
            return Err(forbidden("ProjectRequired"));
        }
        if !self.in_scope && !self.project_missing {
            return Err(forbidden("OutsideProjectScope"));
        }
        if action.tier > self.tier_max {
            return Err(forbidden("TierExceeded"));
        }
        if action.capability == SELF_SCOPED {
            if !companion || actor.device_id() != Some(action.target_id.as_str()) {
                return Err(forbidden("MissingCapability"));
            }
        } else if !grants.contains(action.capability) {
            return Err(forbidden("MissingCapability"));
        }
        if !companion {
            return Ok(());
        }
        if let Some(claim) = action.dispatch {
            if !self.dispatch {
                return Err(forbidden("TaskDispatchDisabled"));
            }
            if self.cap != 0
                && claim.budget_tokens.is_some_and(|b| b == 0 || b > self.cap)
                && !grants.contains("budget_override")
            {
                return Err(forbidden("BudgetCapExceeded"));
            }
        }
        if actor.webauthn().is_some()
            || (self.webauthn_t2 && action.tier >= Tier::T2)
            || (self.guarded_t3 && action.tier == Tier::T3)
        {
            let evidence = actor
                .webauthn()
                .ok_or_else(|| forbidden("WebAuthnRequired"))?;
            if !action
                .factors
                .is_some_and(|f| evidence.binds(&f.webauthn_challenge))
            {
                return Err(forbidden("WebAuthnChallengeMismatch"));
            }
            if !self.replay
                && self.sign_count != 0
                && i64::from(evidence.sign_count) <= self.sign_count
                && !self.continues_webauthn(actor)
            {
                return Err(forbidden("WebAuthnCounterRegressed"));
            }
        }
        if action.confirm_code
            && !action
                .factors
                .and_then(|f| f.confirm_code)
                .is_some_and(|p| p.matches())
        {
            return Err(forbidden("ConfirmCodeMismatch"));
        }
        Ok(())
    }
}

fn seat_key(seat: &arr_types::ExecutionSeat, reason: arr_kernel_api::ConfirmReason) -> String {
    if reason == arr_kernel_api::ConfirmReason::UnverifiedSeat {
        format!("unverified:{}", seat.scope_key())
    } else {
        seat.scope_key()
    }
}

pub(super) fn remember_seat(
    tx: &Connection,
    seat: &arr_types::ExecutionSeat,
    reason: arr_kernel_api::ConfirmReason,
    seq: i64,
) -> Result<(), AppError> {
    save_seat_setting(tx, &seat_key(seat, reason), json!({"auditSeq": seq}))
}

fn save_seat_setting(tx: &Connection, key: &str, value: Value) -> Result<(), AppError> {
    tx.execute("INSERT INTO app_settings(key,value_json,updated_at) VALUES (?1,?2,?3)
        ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at",
        params![key, value.to_string(), crate::clock::now_utc_ms()])
        .map_err(db_error)?;
    Ok(())
}

pub(super) fn revoke_seat(tx: &Connection, key: &str) -> Result<(), AppError> {
    tx.execute(
        "DELETE FROM app_settings WHERE key IN (?1,'unverified:' || ?1)",
        [key],
    )
    .map_err(db_error)?;
    // Revoking a grant must not relax an explicit offline policy.
    tx.execute(
        "DELETE FROM app_settings WHERE key='network:' || ?1
         AND json_extract(value_json,'$.level') IN ('allowlist','open')",
        [key],
    )
    .map_err(db_error)?;
    Ok(())
}

pub(super) fn network_scope(seat: &SeatRef) -> String {
    // Effort is not part of the persisted seat scope.
    arr_types::ExecutionSeat {
        executable_id: seat.executable_id.clone(),
        alias_id: seat.alias_id.clone(),
        device_id: seat.device_id.clone(),
        effort: arr_types::types::Effort::Low,
    }
    .scope_key()
}

pub(super) fn validate_network_seat(seat: &SeatRef) -> Result<(), AppError> {
    // Aliases can contain '/' (remote/...); keep the outer delimiters unambiguous.
    if seat.executable_id.contains('/')
        || seat.device_id.contains('@')
        || [&seat.executable_id, &seat.alias_id, &seat.device_id]
            .iter()
            .any(|id| {
                id.is_empty()
                    || id.trim() != id.as_str()
                    || id.len() > 512
                    || id.chars().any(char::is_control)
            })
    {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "Invalid network seat",
        ));
    }
    Ok(())
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct NetworkPolicy {
    level: NetworkLevel,
    hosts: Vec<String>,
    hosts_digest: String,
}

impl NetworkPolicy {
    pub(super) fn new(level: NetworkLevel, hosts: &[String]) -> Result<Self, AppError> {
        let invalid = || {
            AppError::new(
                ErrorCode::InvalidArgument,
                "Expected 1-128 exact DNS hosts for allowlist and none for other levels",
            )
        };
        let expected = if level == NetworkLevel::Allowlist {
            1..=128
        } else {
            0..=0
        };
        if !expected.contains(&hosts.len()) {
            return Err(invalid());
        }
        let mut hosts = hosts
            .iter()
            .map(|host| {
                arr_kernel_api::sandbox::normalize_proxy_host(host.trim()).ok_or_else(invalid)
            })
            .collect::<Result<Vec<_>, _>>()?;
        hosts.sort_unstable();
        hosts.dedup();
        let hosts_digest = hex::encode(Sha256::digest(hosts.join("\n")));
        Ok(Self {
            level,
            hosts,
            hosts_digest,
        })
    }

    pub(super) fn summary(&self, scope: &str) -> String {
        if self.level == NetworkLevel::Open {
            format!("Allow persistent open network access for {scope}?")
        } else {
            format!(
                "Allow {scope} persistent access to these additional hosts: {}?",
                self.hosts.join(", ")
            )
        }
    }

    fn setting(&self, seq: i64) -> Value {
        let mut setting = json!(self);
        setting["auditSeq"] = json!(seq);
        setting
    }

    fn view(self, seq: i64) -> SeatNetworkView {
        SeatNetworkView {
            level: self.level,
            hosts: self.hosts,
            grant_audit_seq: matches!(self.level, NetworkLevel::Allowlist | NetworkLevel::Open)
                .then_some(seq),
            ..Default::default()
        }
    }

    pub(super) fn remember(
        self,
        tx: &Connection,
        scope: &str,
        seq: i64,
    ) -> Result<SeatNetworkView, AppError> {
        save_seat_setting(tx, &format!("network:{scope}"), self.setting(seq))?;
        Ok(self.view(seq))
    }
}

fn load_network(db: &Connection, scope: &str) -> Result<SeatNetworkView, AppError> {
    let invalid = || forbidden("InvalidNetworkGrant");
    // A copied setting, an older successful grant, or a modified host list must
    // never restore access. Read the setting and its approval in one snapshot.
    let row = db
        .query_row(
            "SELECT s.value_json,a.seq,a.tier,json_extract(a.detail_json,'$.new_value')
             FROM app_settings s LEFT JOIN approval_audit a
               ON a.seq=json_extract(s.value_json,'$.auditSeq') AND a.target_id=?1
              AND a.action='seat.network_access' AND a.outcome='succeeded' AND a.channel='desktop'
              AND NOT EXISTS (SELECT 1 FROM approval_audit newer
                WHERE newer.target_id=?1 AND newer.seq>a.seq AND newer.outcome='succeeded'
                AND (newer.action=a.action OR (newer.action='seat.revoke' AND a.tier IN ('t2','t3'))))
             WHERE s.key='network:' || ?1",
            [scope],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<i64>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()
        .map_err(db_error)?;
    let Some((raw, seq, tier, approved)) = row else {
        return Ok(SeatNetworkView::default());
    };
    let seq = seq.ok_or_else(invalid)?;
    let setting: Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
    let policy: NetworkPolicy =
        serde_json::from_str(&approved.ok_or_else(invalid)?).map_err(|_| invalid())?;
    let action = Action::NetworkAccess(policy.level).descriptor(scope.to_owned());
    if tier != Some(encode_tag(action.tier)?)
        || setting != policy.setting(seq)
        || policy != NetworkPolicy::new(policy.level, &policy.hosts)?
    {
        return Err(invalid());
    }
    Ok(policy.view(seq))
}

impl crate::storage::Storage {
    /// Enforcement is a live carrier property, never a bit from app_settings.
    pub async fn seat_network_get(&self, seat: SeatRef) -> Result<SeatNetworkView, AppError> {
        validate_network_seat(&seat)?;
        self.read(move |conn| load_network(conn, &network_scope(&seat)))
            .await
    }

    pub async fn seat_grant(
        &self,
        seat: &arr_types::ExecutionSeat,
        reason: arr_kernel_api::ConfirmReason,
    ) -> Result<Option<i64>, AppError> {
        if reason == arr_kernel_api::ConfirmReason::NetworkAccess {
            return Ok(self
                .seat_network_get(seat.reference())
                .await?
                .grant_audit_seq);
        }
        let key = seat_key(seat, reason);
        let scope = seat.scope_key();
        let action = match reason {
            arr_kernel_api::ConfirmReason::UnverifiedSeat => "seat.unverified_accepted",
            arr_kernel_api::ConfirmReason::UnsandboxedWrite => "run.unsandboxed_write",
            _ => return Ok(None),
        };
        self.read_seat_grant(key, scope, action).await
    }
}

#[cfg(test)]
mod tests {
    use std::{
        fs, io,
        path::{Path, PathBuf},
    };

    #[test]
    fn only_grants_implements_approval_guard() -> io::Result<()> {
        fn ignored(entry: &fs::DirEntry) -> bool {
            let name = entry.file_name();
            name == "target" || name.to_string_lossy().starts_with('.')
        }

        fn scan(dir: &Path, found: &mut Vec<PathBuf>) -> io::Result<()> {
            for entry in fs::read_dir(dir)? {
                let entry = entry?;
                if ignored(&entry) {
                    continue;
                }
                let path = entry.path();
                if entry.file_type()?.is_dir() {
                    scan(&path, found)?;
                } else if path.extension().is_some_and(|ext| ext == "rs") {
                    let source = fs::read_to_string(&path)?;
                    let words: Vec<_> = source
                        .split(|c: char| !(c.is_alphanumeric() || c == '_'))
                        .filter(|s| !s.is_empty())
                        .collect();
                    for (i, _) in words
                        .iter()
                        .enumerate()
                        .filter(|(_, word)| **word == "ApprovalGuard")
                    {
                        if words.get(i + 1) == Some(&"for")
                            && words[..i]
                                .iter()
                                .rev()
                                .take_while(|w| **w != "fn" && **w != "struct")
                                .any(|w| *w == "impl")
                        {
                            found.push(path.clone());
                        }
                    }
                }
            }
            Ok(())
        }
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .ok_or_else(|| io::Error::other("Missing crates directory"))?;
        let mut found = Vec::new();
        for entry in fs::read_dir(root)? {
            let entry = entry?;
            if ignored(&entry) || !entry.file_type()?.is_dir() {
                continue;
            }
            for name in ["src", "tests"] {
                let dir = entry.path().join(name);
                if dir.is_dir() {
                    scan(&dir, &mut found)?;
                }
            }
        }
        scan(
            &root
                .parent()
                .ok_or_else(|| io::Error::other("Missing workspace root"))?
                .join("src-tauri"),
            &mut found,
        )?;
        assert_eq!(found, [root.join("arr-kernel/src/approval/grants.rs")]);
        Ok(())
    }
}
