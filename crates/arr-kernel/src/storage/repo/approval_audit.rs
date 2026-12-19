use arr_types::redact::{sensitive_env_name, Redactor};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde::Serialize;
use serde_json::{json, Number, Value};
use sha2::{Digest, Sha256};
use ts_rs::TS;

use super::{audit_logs, invalid_text};
pub(crate) fn encode_tag(tag: impl Serialize) -> Result<String, AppError> {
    super::encode_tag(tag)
}

pub(crate) fn db_error(error: rusqlite::Error) -> AppError {
    crate::storage::db::db_error(error)
}
use crate::{
    approval::{confirm::canonical_json, guard::Guard},
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    storage::{db::db_unavailable, Storage},
};

const ZERO_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";
const DOMAIN: &[u8] = b"kordox.approval_audit.v1\x1f";
const COLUMNS: &str = "seq, action, target_id, tier, actor_kind, actor_device_id, channel,
                       webauthn_used, request_id, outcome, detail_json, occurred_at, prev_hash, entry_hash";

/// The hashed payload. Option fields must serialize as explicit JSON nulls.
#[derive(Clone, Debug, Serialize, TS)]
#[ts(rename = "ApprovalAuditEntry")]
pub struct AuditEntry {
    pub action: String,
    pub target_id: String,
    pub tier: String,
    pub actor_kind: String,
    pub actor_device_id: Option<String>,
    pub channel: String,
    pub webauthn_used: bool,
    pub request_id: Option<String>,
    pub outcome: String,
    #[ts(type = "unknown")]
    pub detail: Value,
    pub occurred_at: i64,
}

#[derive(Debug, Serialize, TS)]
#[ts(rename = "ApprovalAuditRecord")]
pub struct AuditRecord {
    pub seq: i64,
    pub prev_hash: String,
    pub entry_hash: String,
    pub entry: AuditEntry,
    // Display-only projection. The original entry remains available for hash verification.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "unknown")]
    pub normalized_detail: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub actor_device_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub actor_device_revoked: Option<bool>,
}

#[derive(Default)]
pub struct AuditFilter {
    pub channel: Option<String>,
    pub device_id: Option<String>,
    pub tier: Option<String>,
    pub outcome: Option<String>,
    pub action: Option<String>,
}

/// Head is the last *verified* row; checked includes the first invalid row.
#[derive(Debug, Default, Serialize, TS)]
pub struct AuditChainReport {
    pub checked: u64,
    pub head_seq: Option<i64>,
    pub head_hash: Option<String>,
    pub first_broken_seq: Option<i64>,
}

// serde_json's optional float_roundtrip feature is not enabled by every host.
// Let serde parse the document, but parse number lexemes with Rust's correctly
// rounded decimal parser so a verifier built with different features gets the same bits.
fn decode_detail(raw: &str) -> serde_json::Result<Value> {
    use serde::de::Error;

    let mut numbers = Vec::new();
    let mut indexed = String::new();
    let mut rest = raw;
    while let Some(i) = rest.find(|c: char| c == '"' || c == '-' || c.is_ascii_digit()) {
        indexed.push_str(&rest[..i]);
        rest = &rest[i..];
        if rest.starts_with('"') {
            let mut stream =
                serde_json::Deserializer::from_str(rest).into_iter::<serde::de::IgnoredAny>();
            stream.next().transpose()?;
            let (quoted, tail) = rest.split_at(stream.byte_offset());
            indexed.push_str(quoted);
            rest = tail;
        } else {
            let end = rest
                .find([',', ']', '}', ' ', '\t', '\r', '\n'])
                .unwrap_or(rest.len());
            let (token, tail) = rest.split_at(end);
            serde_json::from_str::<serde::de::IgnoredAny>(token)?;
            let number = token
                .parse::<i64>()
                .ok()
                .map(Number::from)
                .or_else(|| token.parse::<u64>().ok().map(Number::from))
                .or_else(|| token.parse::<f64>().ok().and_then(Number::from_f64))
                .ok_or_else(|| serde_json::Error::custom("Invalid audit JSON number"))?;
            indexed.push_str(&numbers.len().to_string());
            numbers.push(number);
            rest = tail;
        }
    }
    indexed.push_str(rest);

    fn restore(v: &mut Value, numbers: &[Number]) -> serde_json::Result<()> {
        match v {
            Value::Object(m) => m.values_mut().try_for_each(|v| restore(v, numbers)),
            Value::Array(a) => a.iter_mut().try_for_each(|v| restore(v, numbers)),
            Value::Number(index) => {
                *index = index
                    .as_u64()
                    .and_then(|i| numbers.get(i as usize))
                    .cloned()
                    .ok_or_else(|| serde_json::Error::custom("Invalid audit number index"))?;
                Ok(())
            }
            _ => Ok(()),
        }
    }
    let mut value = serde_json::from_str(&indexed)?;
    restore(&mut value, &numbers)?;
    Ok(value)
}

fn hash(entry: &AuditEntry, prev_hash: &str) -> Result<String, AppError> {
    // Do not let distinct INTEGER timestamps alias in JCS's binary64 domain.
    if entry.occurred_at.unsigned_abs() > (1 << 53) - 1 {
        return Err(db_unavailable(
            "Audit timestamp outside exact JSON integer range",
        ));
    }
    let payload = serde_json::to_value(entry).map_err(|_| db_unavailable("Invalid audit entry"))?;
    Ok(hex::encode(
        Sha256::new()
            .chain_update(DOMAIN)
            .chain_update(prev_hash.as_bytes())
            .chain_update([0x1f])
            .chain_update(audit_json(&payload)?)
            .finalize(),
    ))
}

fn audit_json(value: &Value) -> Result<String, AppError> {
    canonical_json(value).map_err(|_| db_unavailable("Invalid audit JSON"))
}

pub(super) fn redact_path_detail(detail: &mut Value) {
    fn redact(value: &mut Value, redactor: &Redactor) {
        match value {
            Value::Object(fields) => {
                for (key, mut value) in std::mem::take(fields) {
                    match (key.as_str(), value.as_str()) {
                        // Only typed scalar digest fields may bypass path redaction.
                        (
                            "sha256"
                            | "fingerprint"
                            | "digest"
                            | "targetHead"
                            | "targetState"
                            | "expectedOutputsDigest"
                            | "expectedTargetHead"
                            | "expectedTargetState"
                            | "confirmDigest"
                            | "paramsDigest"
                            | "credIdSha256"
                            | "nonceId",
                            Some(hash),
                        ) if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) => (),
                        ("challenge", Some(token))
                            if token.len() == 43
                                && token.bytes().all(|b| {
                                    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')
                                }) => {}
                        (
                            "cardWorktreeId" | "mergeId" | "interruptedMergeId" | "runId"
                            | "taskCardId" | "targetWorktreeId",
                            Some(id),
                        ) if uuid::Uuid::try_parse(id).is_ok() => value = redactor.text(id).into(),
                        _ if sensitive_env_name(&key) && !value.is_null() => {
                            value = "<redacted>".into()
                        }
                        _ => redact(&mut value, redactor),
                    }
                    fields.insert(redactor.location(&key), value);
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|item| redact(item, redactor)),
            Value::String(text) => *text = redactor.location(text),
            _ => (),
        }
    }
    redact(detail, Redactor::diagnostics());
}

fn head(tx: &Transaction<'_>) -> rusqlite::Result<Option<String>> {
    tx.query_row(
        "SELECT entry_hash FROM approval_audit ORDER BY seq DESC LIMIT 1",
        [],
        |r| r.get(0),
    )
    .optional()
}

pub(in crate::storage) fn ensure_genesis(conn: &mut Connection) -> Result<(), AppError> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    if head(&tx).map_err(db_error)?.is_none() {
        let count: i64 = tx
            .query_row("SELECT count(*) FROM devices_legacy_archive", [], |r| {
                r.get(0)
            })
            .map_err(db_error)?;
        let entry = AuditEntry {
            action: "audit_chain_initialized".into(),
            target_id: "schema:0007".into(),
            tier: "t0".into(),
            actor_kind: "system".into(),
            actor_device_id: None,
            channel: "system".into(),
            webauthn_used: false,
            request_id: None,
            outcome: "succeeded".into(),
            detail: json!({"archived_devices": count}),
            occurred_at: now_utc_ms(),
        };
        if insert(&tx, &entry, ZERO_HASH)? != 1 {
            return Err(db_unavailable("Audit chain is missing its genesis"));
        }
    }
    tx.commit().map_err(db_error)
}

/// Append inside the caller's business transaction; never commit it here.
pub fn append(tx: &Transaction<'_>, entry: &AuditEntry) -> Result<i64, AppError> {
    let prev = head(tx)
        .map_err(db_error)?
        .ok_or_else(|| db_unavailable("Audit chain not initialized"))?;
    if matches!(
        entry.action.as_str(),
        "harvest.integrity" | "harvest.findings_accepted" | "merge.apply" | "merge.recover"
    ) {
        // Use the same sanitized projection for storage and for the chain hash.
        let mut entry = entry.clone();
        redact_path_detail(&mut entry.detail);
        insert(tx, &entry, &prev)
    } else {
        insert(tx, entry, &prev)
    }
}

fn insert(tx: &Transaction<'_>, e: &AuditEntry, prev: &str) -> Result<i64, AppError> {
    tx.query_row("INSERT INTO approval_audit (action, target_id, tier, actor_kind, actor_device_id,
                  channel, webauthn_used, request_id, outcome, detail_json, occurred_at, prev_hash, entry_hash)
                  VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13) RETURNING seq",
        params![e.action, e.target_id, e.tier, e.actor_kind, e.actor_device_id, e.channel,
                e.webauthn_used, e.request_id, e.outcome, audit_json(&e.detail)?, e.occurred_at, prev, hash(e, prev)?],
        |r| r.get(0)).map_err(db_error)
}

fn decode(r: &Row<'_>) -> rusqlite::Result<AuditRecord> {
    Ok(AuditRecord {
        seq: r.get(0)?,
        prev_hash: r.get(12)?,
        entry_hash: r.get(13)?,
        normalized_detail: None,
        actor_device_name: None,
        actor_device_revoked: None,
        entry: AuditEntry {
            action: r.get(1)?,
            target_id: r.get(2)?,
            tier: r.get(3)?,
            actor_kind: r.get(4)?,
            actor_device_id: r.get(5)?,
            channel: r.get(6)?,
            webauthn_used: match r.get::<_, i64>(7)? {
                0 => false,
                1 => true,
                n => return Err(rusqlite::Error::IntegralValueOutOfRange(7, n)),
            },
            request_id: r.get(8)?,
            outcome: r.get(9)?,
            detail: decode_detail(&r.get::<_, String>(10)?).map_err(|err| invalid_text(10, err))?,
            occurred_at: r.get(11)?,
        },
    })
}

fn normalize_historical_codes(value: &mut Value) {
    match value {
        Value::String(code)
            if matches!(
                ErrorCode::from_wire(code),
                ErrorCode::RemoteUnavailable
                    | ErrorCode::RemoteAuthFailed
                    | ErrorCode::RemoteResultUnknown
                    | ErrorCode::ConfirmationRequired
            ) =>
        {
            *code = ErrorCode::normalize_wire(std::mem::take(code));
        }
        Value::Object(fields) => fields.values_mut().for_each(normalize_historical_codes),
        Value::Array(items) => items.iter_mut().for_each(normalize_historical_codes),
        _ => {}
    }
}

impl Storage {
    pub(crate) async fn guarded<T: Send + 'static>(
        &self,
        mut guard: Guard,
        execute: impl FnOnce(&mut Guard, &Transaction<'_>) -> Result<T, AppError> + Send + 'static,
    ) -> Result<T, AppError> {
        self.write(move |conn| guard.transaction(conn, execute))
            .await
    }

    pub async fn append_approval_audit(&self, entry: AuditEntry) -> Result<i64, AppError> {
        self.write(move |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let seq = append(&tx, &entry)?;
            tx.commit().map_err(db_error)?;
            Ok(seq)
        })
        .await
    }

    /// Newest first. Use the last returned seq as the exclusive cursor for the next page.
    pub async fn list_approval_audit(
        &self,
        filter: AuditFilter,
        before_seq: Option<i64>,
        limit: u32,
    ) -> Result<Vec<AuditRecord>, AppError> {
        self.read(move |conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {COLUMNS}, d.display_name,
                        CASE WHEN d.id IS NULL THEN NULL WHEN d.revoked_at IS NOT NULL THEN 1 ELSE 0 END
                 FROM approval_audit a LEFT JOIN companion_devices d ON d.id = a.actor_device_id
                 WHERE a.seq <= ?1 AND (?2 IS NULL OR a.channel=?2) AND (?3 IS NULL OR a.actor_device_id=?3)
                   AND (?4 IS NULL OR a.tier=?4) AND (?5 IS NULL OR a.outcome=?5)
                   AND (?6 IS NULL OR a.action=?6)
                 ORDER BY a.seq DESC LIMIT ?7"
            )).map_err(db_error)?;
            let params = params![
                before_seq.map_or(i64::MAX, |seq| seq.saturating_sub(1)),
                filter.channel, filter.device_id, filter.tier, filter.outcome, filter.action, limit.min(500)
            ];
            let rows = stmt.query_map(params, |row| {
                let mut record = decode(row)?;
                record.actor_device_name = row.get(14)?;
                record.actor_device_revoked = row.get(15)?;
                let mut detail = record.entry.detail.clone();
                normalize_historical_codes(&mut detail);
                if detail != record.entry.detail {
                    record.normalized_detail = Some(detail);
                }
                Ok(record)
            }).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        }).await
    }

    pub async fn verify_approval_audit_chain(&self) -> Result<AuditChainReport, AppError> {
        self.read(|conn| {
            // Read the AUTOINCREMENT high-water mark in the same snapshot as the chain.
            // Otherwise a concurrent append could look like a missing tail row.
            let snapshot = conn.unchecked_transaction().map_err(db_error)?;
            let high_water: i64 = snapshot.query_row(
                "SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='approval_audit'),0)",
                [], |r| r.get(0),
            ).map_err(db_error)?;
            let mut stmt = snapshot
                .prepare(&format!(
                    "SELECT {COLUMNS} FROM approval_audit ORDER BY seq"
                ))
                .map_err(db_error)?;
            let mut rows = stmt.query([]).map_err(db_error)?;
            let mut report = AuditChainReport::default();
            while let Some(row) = rows.next().map_err(db_error)? {
                let expected_seq = report.head_seq.unwrap_or(0) + 1;
                report.checked += 1;
                report.first_broken_seq = Some(expected_seq);
                let record = match decode(row) {
                    Ok(record) => record,
                    // Invalid stored column types / malformed detail are evidence of corruption.
                    Err(
                        rusqlite::Error::FromSqlConversionFailure(..)
                        | rusqlite::Error::InvalidColumnType(..)
                        | rusqlite::Error::IntegralValueOutOfRange(..),
                    ) => break,
                    Err(err) => return Err(db_error(err)),
                };
                let prev = report.head_hash.as_deref().unwrap_or(ZERO_HASH);
                if record.seq != expected_seq
                    || record.prev_hash != prev
                    || row.get_ref(10).map_err(db_error)?.as_str().ok()
                        != Some(audit_json(&record.entry.detail)?.as_str())
                    || !hash(&record.entry, prev).is_ok_and(|digest| digest == record.entry_hash)
                {
                    break;
                }
                report.first_broken_seq = None;
                report.head_seq = Some(record.seq);
                report.head_hash = Some(record.entry_hash);
            }
            let last = report.head_seq.unwrap_or(0);
            if report.first_broken_seq.is_none() && (last == 0 || last < high_water) {
                report.first_broken_seq = Some(last + 1);
            }
            Ok(report)
        })
        .await
    }
}

pub(crate) fn append_log(
    tx: &Transaction<'_>,
    seq: i64,
    mut entry: audit_logs::AuditEntry,
) -> Result<(), AppError> {
    entry.payload.get_or_insert_with(|| json!({}))["approvalAuditSeq"] = json!(seq);
    audit_logs::insert(tx, entry).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::AppPaths;

    type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

    fn fixture(root: &std::path::Path) -> Result<(Storage, Connection)> {
        let paths = AppPaths {
            data_dir: root.into(),
            db_path: root.join("db"),
            log_dir: root.join("log"),
            config_dir: root.join("config"),
            aliases_path: root.join("aliases.json"),
            temp_dir: root.join("temp"),
            sandbox_work_dir: root.join("sandbox-work"),
        };
        Ok((Storage::init(&paths)?, Connection::open(&paths.db_path)?))
    }

    fn entry(action: &str) -> AuditEntry {
        AuditEntry {
            action: action.into(),
            target_id: "card".into(),
            tier: "t2".into(),
            actor_kind: "user".into(),
            actor_device_id: Some("phone".into()),
            channel: "companion_direct".into(),
            webauthn_used: true,
            request_id: None,
            outcome: "succeeded".into(),
            detail: json!({}),
            occurred_at: 1,
        }
    }

    #[tokio::test]
    async fn action_filter_precedes_limit_on_every_page() -> Result {
        let dir = tempfile::tempdir()?;
        let (db, _) = fixture(dir.path())?;
        for action in [
            "merge.apply",
            "merge.rollback",
            "merge.apply",
            "merge.rollback",
        ] {
            db.append_approval_audit(entry(action)).await?;
        }
        let filter = || AuditFilter {
            action: Some("merge.apply".into()),
            ..Default::default()
        };
        let first = db.list_approval_audit(filter(), None, 1).await?;
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].seq, 4);
        let next = db
            .list_approval_audit(filter(), Some(first[0].seq), 1)
            .await?;
        assert_eq!(next.len(), 1);
        assert_eq!(next[0].seq, 2);
        Ok(())
    }

    #[tokio::test]
    async fn device_projection_is_live_and_not_required_for_verification() -> Result {
        let dir = tempfile::tempdir()?;
        let (db, sql) = fixture(dir.path())?;
        let seq = db.append_approval_audit(entry("merge.apply")).await?;
        let latest = || db.list_approval_audit(AuditFilter::default(), None, 1);
        let missing = latest().await?;
        let wire = serde_json::to_value(&missing[0])?;
        assert!(wire.get("actor_device_name").is_none());
        assert!(wire.get("actor_device_revoked").is_none());
        assert_eq!(db.verify_approval_audit_chain().await?.head_seq, Some(seq));

        sql.execute_batch(
            "INSERT INTO companion_devices(id,display_name,pubkey,fingerprint,created_at)
             VALUES('phone','Phone','key','fp',1)",
        )?;
        let active = latest().await?;
        assert_eq!(active[0].actor_device_name.as_deref(), Some("Phone"));
        assert_eq!(active[0].actor_device_revoked, Some(false));
        sql.execute_batch("UPDATE companion_devices SET display_name='Old phone', revoked_at=2")?;
        let revoked = latest().await?;
        assert_eq!(revoked[0].actor_device_name.as_deref(), Some("Old phone"));
        assert_eq!(revoked[0].actor_device_revoked, Some(true));
        assert_eq!(serde_json::to_value(&revoked[0].entry)?, wire["entry"]);
        assert_eq!(revoked[0].entry_hash, missing[0].entry_hash);

        sql.execute_batch("DROP TABLE companion_devices")?;
        let report = db.verify_approval_audit_chain().await?;
        assert_eq!(report.first_broken_seq, None);
        assert_eq!(report.head_hash, Some(missing[0].entry_hash.clone()));
        Ok(())
    }
}
