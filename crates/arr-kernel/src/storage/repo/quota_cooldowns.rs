use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};

use crate::{error::AppError, storage::db::db_error};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuotaCooldown {
    pub scope_key: String,
    pub provider: String,
    pub class: String,
    /// No known reset time; only confirmed recovery may clear this cooldown.
    pub until_ms: Option<i64>,
    pub strikes: i64,
    pub observed_at: i64,
    pub source_span_id: Option<String>,
}

const COLUMNS: &str = "scope_key, provider, class, until_ms, strikes, observed_at, source_span_id";

pub fn upsert(tx: &Transaction<'_>, cooldown: &QuotaCooldown) -> Result<(), AppError> {
    tx.execute(
        "INSERT INTO quota_cooldowns (scope_key, provider, class, until_ms, strikes, observed_at, source_span_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT (scope_key) DO UPDATE SET provider = excluded.provider, class = excluded.class,
            until_ms = excluded.until_ms, strikes = excluded.strikes,
            observed_at = excluded.observed_at, source_span_id = excluded.source_span_id",
        params![
            cooldown.scope_key, cooldown.provider, cooldown.class, cooldown.until_ms,
            cooldown.strikes, cooldown.observed_at, cooldown.source_span_id,
        ],
    ).map_err(db_error)?;
    Ok(())
}

pub fn get(conn: &Connection, scope_key: &str) -> Result<Option<QuotaCooldown>, AppError> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM quota_cooldowns WHERE scope_key = ?1"),
        [scope_key],
        decode,
    )
    .optional()
    .map_err(db_error)
}

pub fn list_by_provider(conn: &Connection, provider: &str) -> Result<Vec<QuotaCooldown>, AppError> {
    let mut stmt = conn
        .prepare_cached(&format!(
            "SELECT {COLUMNS} FROM quota_cooldowns WHERE provider = ?1 ORDER BY scope_key"
        ))
        .map_err(db_error)?;
    let rows = stmt.query_map([provider], decode).map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

pub fn clear(tx: &Transaction<'_>, scope_key: &str) -> Result<(), AppError> {
    tx.execute(
        "DELETE FROM quota_cooldowns WHERE scope_key = ?1",
        [scope_key],
    )
    .map_err(db_error)?;
    Ok(())
}

fn decode(row: &Row<'_>) -> rusqlite::Result<QuotaCooldown> {
    Ok(QuotaCooldown {
        scope_key: row.get(0)?,
        provider: row.get(1)?,
        class: row.get(2)?,
        until_ms: row.get(3)?,
        strikes: row.get(4)?,
        observed_at: row.get(5)?,
        source_span_id: row.get(6)?,
    })
}

pub(crate) fn active(
    conn: &Connection,
    provider: &str,
    scope: &str,
    device: &str,
    now: i64,
) -> Result<Vec<QuotaCooldown>, AppError> {
    let mut stmt=conn.prepare_cached(
        "SELECT q.scope_key,q.provider,q.class,q.until_ms,q.strikes,q.observed_at,q.source_span_id,
                CASE WHEN e.runner='local' THEN 'local' ELSE e.exec_node END
         FROM quota_cooldowns q LEFT JOIN execution_spans e ON e.id=q.source_span_id
         WHERE q.provider=?1 AND (q.until_ms IS NULL OR q.until_ms>?2)
         ORDER BY q.scope_key").map_err(db_error)?;
    let mut rows = stmt.query(params![provider, now]).map_err(db_error)?;
    let mut hits = Vec::new();
    while let Some(row) = rows.next().map_err(db_error)? {
        let cooldown = decode(row).map_err(db_error)?;
        let origin: Option<String> = row.get(7).map_err(db_error)?;
        if QuotaCooldown::scopes_match(
            scope,
            provider,
            &cooldown.scope_key,
            &cooldown.provider,
            origin.as_deref() != Some(device),
        ) {
            hits.push(cooldown);
        }
    }
    Ok(hits)
}

/// Never clear a later strike using a success that raced with it.
pub(crate) fn clear_confirmed(
    tx: &Transaction<'_>,
    row: &QuotaCooldown,
    writer: &crate::orchestrator::events::Writer<'_, '_>,
    reason: &str,
) -> Result<bool, AppError> {
    let changed = tx
        .execute(
            "DELETE FROM quota_cooldowns WHERE scope_key=?1 AND observed_at=?2 AND strikes=?3
             AND until_ms IS NULL",
            params![row.scope_key, row.observed_at, row.strikes],
        )
        .map_err(db_error)?;
    if changed != 0 {
        writer.append(crate::orchestrator::events::Kind::QuotaCleared,serde_json::json!({
            "scope_key":row.scope_key,"provider":row.provider,"reason":reason,"strikes":row.strikes,
        }),None)?;
    }
    Ok(changed != 0)
}

/// A local live check must prove the same scope, alias and frozen revision.
/// An unknown scope cannot identify the account that incurred the strike.
pub(crate) fn clear_probed(tx: &Transaction<'_>, scope: &str, now: i64) -> Result<bool, AppError> {
    use crate::orchestrator::events::Writer;
    if scope.starts_with("unknown:") {
        return Ok(false);
    }
    let Some(row) = get(tx, scope)?.filter(|r| r.until_ms.is_none()) else {
        return Ok(false);
    };
    let run: Option<String>=tx.query_row(
        "SELECT r.id FROM execution_spans e JOIN orchestration_runs r ON r.turn_id=e.turn_id
         JOIN cli_probes p ON p.executable=e.executable JOIN json_each(p.detail_json,'$.liveChecks') c
         WHERE e.id=?1 AND e.quota_scope=?2 AND e.runner='local' AND p.live=1 AND p.ok=1
           AND p.probed_at>?3 AND p.probed_at<=?4 AND json_extract(p.detail_json,'$.aliasesRevision')=e.aliases_revision
           AND json_extract(c.value,'$.quotaScope')=?2
           AND json_extract(c.value,'$.alias')=e.model_alias AND json_extract(c.value,'$.ok')=1 LIMIT 1",
        params![row.source_span_id,scope,row.observed_at,now],|r|r.get(0)).optional().map_err(db_error)?;
    let Some(run) = run else { return Ok(false) };
    let Some(writer) = Writer::new(tx, &run, now)? else {
        return Ok(false);
    };
    let cleared = clear_confirmed(tx, &row, &writer, "live_probe")?;
    writer.checkpoint(false)?;
    Ok(cleared)
}
