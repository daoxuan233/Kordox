use arr_kernel_api::{
    verify::{VerifyCheckSpec, VerifyProfileSpec, MAX_VERIFY_CONFIG_BYTES},
    ActorContext, ActorKind, Channel, ConfirmGate, ConfirmReason, Tier,
};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    approval::confirm,
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ids::new_id,
    storage::{db::db_error, Storage},
    verification::validate_verify_profile,
};

use super::{encode_tag, not_found, read_count, read_optional_tag, read_tag};

const MATCHED_AUDIT: &str =
    "p.source IN ('repo_file','detected') AND a.action='verify.trust' AND a.target_id=p.id
    AND a.channel='desktop' AND a.actor_kind='user' AND a.outcome='succeeded'
    AND a.tier='t2' AND json_extract(a.detail_json, '$.config_sha256')=p.config_sha256";
const TRUST_LINK: &str = "a.seq=p.trusted_audit_seq AND a.occurred_at=p.trusted_at";

fn select_snapshot(audit_link: &str) -> String {
    format!(
        "SELECT p.id, p.project_id, p.source, p.config_sha256, p.config_toml,
                a.occurred_at, a.seq, a.channel, a.actor_device_id, p.created_at,
                d.id, d.rev, d.context_json, CAST(json_extract(d.choice_json, '$.confirm') AS TEXT),
                CAST(json_extract(a.detail_json, '$.confirm') AS TEXT)
         FROM verify_profiles p LEFT JOIN approval_audit a
           ON {audit_link} AND {MATCHED_AUDIT}
         LEFT JOIN decisions d ON d.id=json_extract(a.detail_json, '$.decisionId')
           AND d.run_id=json_extract(a.detail_json, '$.runId')
           AND d.kind='verify_untrusted' AND d.state='resolved' AND d.choice='trust_and_run'
           AND d.actor='user' AND d.actor_channel='desktop' AND d.actor_device_id IS a.actor_device_id
           AND d.request_id=a.request_id AND EXISTS (
               SELECT 1 FROM orchestration_runs r
                WHERE r.id=d.run_id AND r.project_id=p.project_id AND r.verify_profile_id=p.id)"
    )
}

fn harness_profile(
    conn: &Connection,
    req: &crate::ipc::dto::VerifyProfileGetReq,
) -> Result<Option<VerifyProfileSnapshot>, AppError> {
    // The project default is the most recently frozen configuration, not the
    // most recently trusted one. A requested run must never fall back to it.
    conn.query_row(
        &format!(
            "{} WHERE p.project_id=?1 AND
            (?2 IS NULL OR EXISTS (SELECT 1 FROM orchestration_runs r
             WHERE r.id=?2 AND r.project_id=p.project_id AND r.verify_profile_id=p.id))
            ORDER BY (SELECT MAX(created_at) FROM orchestration_runs WHERE verify_profile_id=p.id)
              DESC, p.created_at DESC, p.rowid DESC LIMIT 1",
            select_snapshot(TRUST_LINK)
        ),
        params![req.project_id, req.run_id],
        decode,
    )
    .optional()
    .map_err(db_error)
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VerifyProfileSource {
    RepoFile,
    Detected,
    UserSettings,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifyProfileSnapshot {
    pub id: String,
    pub project_id: String,
    pub source: VerifyProfileSource,
    pub config_sha256: String,
    pub config_toml: String,
    pub trusted_at: Option<i64>,
    pub trusted_audit_seq: Option<i64>,
    pub trusted_by_channel: Option<Channel>,
    pub trusted_by_device_id: Option<String>,
    pub created_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct VerifyProfileDiff {
    pub previous_sha256: Option<String>,
    pub added: Vec<VerifyCheckSpec>,
    pub removed: Vec<VerifyCheckSpec>,
    pub changed: Vec<VerifyCheckChange>,
    pub order_changed: bool,
    pub defaults_changed: bool,
    pub worktree_changed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct VerifyCheckChange {
    pub before: VerifyCheckSpec,
    pub after: VerifyCheckSpec,
}

impl Storage {
    pub async fn verify_profile_get(
        &self,
        req: crate::ipc::dto::VerifyProfileGetReq,
        runs: &crate::runs::RunService,
    ) -> Result<Option<crate::ipc::dto::VerifyProfileView>, AppError> {
        let provider = runs.verifier.clone();
        self.read(move |conn| {
            let Some(p) = harness_profile(conn, &req)? else {
                return Ok(None);
            };
            let mut suggestions = Vec::new();
            if p.source == VerifyProfileSource::Detected {
                if let Some(provider) = provider {
                    suggestions = provider
                        .parse_profile(&p.config_toml)?
                        .checks
                        .into_iter()
                        .map(|c| c.run)
                        .collect();
                }
            }
            Ok(Some(crate::ipc::dto::VerifyProfileView {
                id: p.id,
                source: encode_tag(p.source)?,
                config_sha256: p.config_sha256,
                config_toml: p.config_toml,
                trusted_at: p.trusted_at,
                trusted_audit_seq: p.trusted_audit_seq,
                suggestions,
            }))
        })
        .await
    }

    /// Insert a byte-exact snapshot without altering an existing row or its trust.
    pub async fn insert_verify_profile_snapshot(
        &self,
        project_id: &str,
        source: VerifyProfileSource,
        config_toml: &str,
    ) -> Result<VerifyProfileSnapshot, AppError> {
        if config_toml.len() > MAX_VERIFY_CONFIG_BYTES || config_toml.contains('\0') {
            return Err(AppError::new(
                ErrorCode::ConfigInvalid,
                "Verify config is invalid or exceeds 64 KiB",
            ));
        }
        let config_sha256 = hex::encode(Sha256::digest(config_toml.as_bytes()));
        let (project_id, config_toml) = (project_id.to_owned(), config_toml.to_owned());
        self.write(move |conn| {
            conn.execute(
                "INSERT INTO verify_profiles (id, project_id, source, config_sha256, config_toml, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(project_id, source, config_sha256) DO NOTHING",
                params![new_id(), project_id, encode_tag(source)?, config_sha256, config_toml, now_utc_ms()],
            ).map_err(db_error)?;
            let snapshot = by_source_hash(conn, &project_id, source, &config_sha256)?.ok_or_else(|| not_found("Verify profile"))?;
            if snapshot.config_toml != config_toml {
                return Err(AppError::new(ErrorCode::ConfigInvalid, "Verify snapshot content does not match its hash"));
            }
            Ok(snapshot)
        }).await
    }

    pub async fn verify_profile_by_id(
        &self,
        id: &str,
    ) -> Result<Option<VerifyProfileSnapshot>, AppError> {
        let id = id.to_owned();
        self.read(move |conn| by_id(conn, &id)).await
    }

    pub(crate) async fn skip_detected_verification(
        &self,
        project_id: &str,
    ) -> Result<bool, AppError> {
        let project_id = project_id.to_owned();
        self.read(move |conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM verify_detected_preferences WHERE project_id=?1)",
                [project_id],
                |row| row.get(0),
            )
            .map_err(db_error)
        })
        .await
    }

    /// Repository trust is keyed by exact file bytes; discovery is not a trust source.
    pub async fn verify_profile_by_hash(
        &self,
        project_id: &str,
        config_sha256: &str,
    ) -> Result<Option<VerifyProfileSnapshot>, AppError> {
        let (project_id, config_sha256) = (project_id.to_owned(), config_sha256.to_owned());
        self.read(move |conn| by_hash(conn, &project_id, &config_sha256))
            .await
    }

    pub async fn latest_trusted_verify_profile(
        &self,
        project_id: &str,
    ) -> Result<Option<VerifyProfileSnapshot>, AppError> {
        let project_id = project_id.to_owned();
        self.read(move |conn| latest_trusted(conn, &project_id))
            .await
    }

    /// The provider supplies TOML parsing; storage never reparses from a worktree.
    pub async fn verify_profile_diff_summary(
        &self,
        project_id: &str,
        candidate_sha256: &str,
        mut parse: impl FnMut(&str) -> Result<VerifyProfileSpec, AppError>,
    ) -> Result<VerifyProfileDiff, AppError> {
        let (project_id, candidate_sha256) = (project_id.to_owned(), candidate_sha256.to_owned());
        let (latest, candidate) = self
            .read(move |conn| {
                let tx = conn.unchecked_transaction().map_err(db_error)?;
                let candidate = by_hash(&tx, &project_id, &candidate_sha256)?
                    .ok_or_else(|| not_found("Verify profile"))?;
                Ok((latest_trusted(&tx, &project_id)?, candidate))
            })
            .await?;
        let current = parse(&candidate.config_toml)?;
        validate_verify_profile(&current)?;
        let previous = latest
            .as_ref()
            .map(|row| parse(&row.config_toml))
            .transpose()?;
        if let Some(previous) = &previous {
            validate_verify_profile(previous)?;
        }
        Ok(diff(
            latest.map(|row| row.config_sha256),
            previous.as_ref(),
            &current,
        ))
    }
}

/// Link a successful desktop audit to its resolved confirmation, in the same guarded transaction.
pub fn mark_trusted(
    tx: &Transaction<'_>,
    project_id: &str,
    profile_id: &str,
    actor: &ActorContext,
    audit_seq: i64,
) -> Result<VerifyProfileSnapshot, AppError> {
    let denied = || {
        AppError::new(
            ErrorCode::GuardForbidden,
            "Verify trust requires matching desktop user approval",
        )
    };
    if actor.channel() != Channel::Desktop || actor.kind() != ActorKind::User {
        return Err(denied());
    }
    let snapshot = by_id(tx, profile_id)?
        .filter(|snapshot| snapshot.project_id == project_id)
        .ok_or_else(denied)?;
    let candidate = tx
        .query_row(
            &format!(
                "{} WHERE p.id=?1",
                select_snapshot("a.seq=?2 AND a.actor_device_id IS ?3 AND a.request_id IS ?4")
            ),
            params![
                snapshot.id,
                audit_seq,
                actor.device_id(),
                actor.request_id()
            ],
            decode,
        )
        .map_err(db_error)?;
    let occurred_at = candidate.trusted_at.ok_or_else(denied)?;
    if snapshot.trusted_at.is_some() {
        return Ok(snapshot);
    }
    // Legacy or mismatched links are invisible to readers, not grandfathered.
    // A new confirmed decision can replace the link without rewriting audit history.
    let changed = tx
        .execute(
            "UPDATE verify_profiles SET trusted_at=?2, trusted_audit_seq=?3 WHERE id=?1",
            params![snapshot.id, occurred_at, audit_seq],
        )
        .map_err(db_error)?;
    if changed != 1 {
        return Err(denied());
    }
    Ok(candidate)
}

pub(super) fn valid_sha256(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub(super) fn by_id(
    conn: &Connection,
    id: &str,
) -> Result<Option<VerifyProfileSnapshot>, AppError> {
    conn.query_row(
        &format!("{} WHERE p.id=?1", select_snapshot(TRUST_LINK)),
        [id],
        decode,
    )
    .optional()
    .map_err(db_error)
}

pub(super) fn bound_to_card(
    conn: &Connection,
    card: &str,
    attempt: u32,
    round: u32,
) -> Result<Option<VerifyProfileSnapshot>, AppError> {
    conn.query_row(
        &format!(
            "{} JOIN orchestration_runs r ON r.verify_profile_id=p.id AND r.project_id=p.project_id
            JOIN task_cards c ON c.run_id=r.id
            WHERE c.id=?1 AND c.attempts=?2 AND c.verify_round=?3 AND a.seq IS NOT NULL",
            select_snapshot(TRUST_LINK)
        ),
        params![card, attempt, round],
        decode,
    )
    .optional()
    .map(|snapshot| snapshot.filter(|profile| profile.trusted_at.is_some()))
    .map_err(db_error)
}

fn by_hash(
    conn: &Connection,
    project_id: &str,
    hash: &str,
) -> Result<Option<VerifyProfileSnapshot>, AppError> {
    by_source_hash(conn, project_id, VerifyProfileSource::RepoFile, hash)
}

fn by_source_hash(
    conn: &Connection,
    project_id: &str,
    source: VerifyProfileSource,
    hash: &str,
) -> Result<Option<VerifyProfileSnapshot>, AppError> {
    conn.query_row(
        &format!(
            "{} WHERE p.project_id=?1 AND p.config_sha256=?2 AND p.source=?3",
            select_snapshot(TRUST_LINK)
        ),
        params![project_id, hash, encode_tag(source)?],
        decode,
    )
    .optional()
    .map_err(db_error)
}

fn latest_trusted(
    conn: &Connection,
    project_id: &str,
) -> Result<Option<VerifyProfileSnapshot>, AppError> {
    let mut stmt = conn.prepare(&format!(
        "{} WHERE p.project_id=?1 AND p.source='repo_file' AND d.id IS NOT NULL ORDER BY a.seq DESC",
        select_snapshot(TRUST_LINK)
    )).map_err(db_error)?;
    let mut rows = stmt.query([project_id]).map_err(db_error)?;
    while let Some(row) = rows.next().map_err(db_error)? {
        let snapshot = decode(row).map_err(db_error)?;
        if snapshot.trusted_at.is_some() {
            return Ok(Some(snapshot));
        }
    }
    Ok(None)
}

fn confirmed(row: &Row<'_>, profile_id: &str, config_sha256: &str) -> rusqlite::Result<bool> {
    let Some(decision_id) = row.get::<_, Option<String>>(10)? else {
        return Ok(false);
    };
    let Some(rev) = read_count(row, 11)?.checked_sub(1) else {
        return Ok(false);
    };
    let Ok(context) = serde_json::from_str::<String>(&row.get::<_, String>(12)?) else {
        return Ok(false);
    };
    let payload =
        confirm::verify_trust_payload(&decision_id, rev, profile_id, config_sha256, &context);
    let Ok(expected) = confirm::issue(ConfirmReason::VerifyTrust, Tier::T2, &payload) else {
        return Ok(false);
    };
    for column in [13, 14] {
        let stored = row.get::<_, Option<String>>(column)?;
        if stored
            .and_then(|gate| serde_json::from_str::<ConfirmGate>(&gate).ok())
            .as_ref()
            != Some(&expected)
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn decode(row: &Row<'_>) -> rusqlite::Result<VerifyProfileSnapshot> {
    let config_sha256: String = row.get(3)?;
    let config_toml: String = row.get(4)?;
    if config_toml.len() > MAX_VERIFY_CONFIG_BYTES
        || config_toml.contains('\0')
        || hex::encode(Sha256::digest(config_toml.as_bytes())) != config_sha256
    {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let id = row.get::<_, String>(0)?;
    let confirmed = confirmed(row, &id, &config_sha256)?;
    Ok(VerifyProfileSnapshot {
        id,
        project_id: row.get(1)?,
        source: read_tag(row, 2)?,
        config_sha256,
        config_toml,
        trusted_at: if confirmed { row.get(5)? } else { None },
        trusted_audit_seq: if confirmed { row.get(6)? } else { None },
        trusted_by_channel: if confirmed {
            read_optional_tag(row, 7)?
        } else {
            None
        },
        trusted_by_device_id: if confirmed { row.get(8)? } else { None },
        created_at: row.get(9)?,
    })
}

fn diff(
    previous_sha256: Option<String>,
    old: Option<&VerifyProfileSpec>,
    new: &VerifyProfileSpec,
) -> VerifyProfileDiff {
    use std::collections::HashMap;

    let old_checks = old.map_or(&[][..], |profile| profile.checks.as_slice());
    let index = |checks: &[VerifyCheckSpec]| {
        checks
            .iter()
            .enumerate()
            .map(|(i, check)| (check.id.clone(), i))
            .collect::<HashMap<_, _>>()
    };
    let old_by_id = index(old_checks);
    let new_by_id = index(&new.checks);
    let mut summary = VerifyProfileDiff {
        previous_sha256,
        added: Vec::new(),
        removed: old_checks
            .iter()
            .filter(|check| !new_by_id.contains_key(&check.id))
            .cloned()
            .collect(),
        changed: Vec::new(),
        order_changed: false,
        defaults_changed: old.is_some_and(|old| old.defaults != new.defaults),
        worktree_changed: old.is_some_and(|old| old.worktree != new.worktree),
    };
    let mut last = None;
    for check in &new.checks {
        if let Some(&position) = old_by_id.get(&check.id) {
            summary.order_changed |= last.is_some_and(|last| last > position);
            last = Some(position);
            let before = &old_checks[position];
            if before != check {
                summary.changed.push(VerifyCheckChange {
                    before: before.clone(),
                    after: check.clone(),
                });
            }
        } else {
            summary.added.push(check.clone());
        }
    }
    summary
}
