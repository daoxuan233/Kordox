use std::collections::HashMap;

use rusqlite::{params, Connection, Row};
use serde_json::json;

use crate::{
    error::AppError,
    ipc::dto::SpanUsageView,
    storage::{db::db_error, Storage},
};

use super::{bind_count, encode_json, read_optional_count, spans::SpanUsage};

impl Storage {
    pub async fn upsert_usage(&self, span_id: &str, usage: SpanUsage) -> Result<(), AppError> {
        use crate::orchestrator::events::{self, Kind};
        use rusqlite::TransactionBehavior;

        let span_id = span_id.to_owned();
        self.write(move |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            upsert(&tx, &span_id, &usage)?;
            if let Some(run_id) = events::run_for_span(&tx, &span_id)? {
                if let Some(writer) = events::Writer::new(&tx, &run_id, usage.occurred_at)? {
                    let scope: Option<String> = tx
                        .query_row(
                            "SELECT quota_scope FROM execution_spans WHERE id=?1",
                            [&span_id],
                            |row| row.get(0),
                        )
                        .map_err(db_error)?;
                    writer.append(
                        Kind::UsageRecorded,
                        json!({
                            "span": span_id,
                            "quota_scope": scope,
                            "input": usage.input,
                            "output": usage.output,
                            "cached": usage.cached,
                            "sourceSeq": usage.source_seq,
                            "occurredAt": usage.occurred_at,
                        }),
                        None,
                    )?;
                    writer.checkpoint(false)?;
                }
            }
            tx.commit().map_err(db_error)
        })
        .await
    }

    pub async fn usage_for(
        &self,
        span_ids: &[String],
    ) -> Result<HashMap<String, SpanUsageView>, AppError> {
        let ids = encode_json(&span_ids)?;
        self.read(move |conn| for_ids(conn, &ids).map_err(db_error))
            .await
    }
}

pub(super) fn upsert(conn: &Connection, span_id: &str, usage: &SpanUsage) -> Result<(), AppError> {
    conn.execute(
        "INSERT INTO span_usage
             (span_id, tokens_in, tokens_out, tokens_cached, usage_raw_json, source_seq, occurred_at, origin)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'parser')
         ON CONFLICT (span_id) DO UPDATE SET tokens_in = excluded.tokens_in,
             tokens_out = excluded.tokens_out, tokens_cached = excluded.tokens_cached,
             usage_raw_json = excluded.usage_raw_json, source_seq = excluded.source_seq,
             occurred_at = excluded.occurred_at, origin = excluded.origin",
        params![
            span_id,
            usage.input.map(bind_count).transpose()?,
            usage.output.map(bind_count).transpose()?,
            usage.cached.map(bind_count).transpose()?,
            encode_json(&json!({"input": usage.input, "output": usage.output, "cached": usage.cached}))?,
            bind_count(usage.source_seq)?,
            usage.occurred_at,
        ],
    )
    .map_err(db_error)?;
    // Keep the legacy event ID on conflict so the audit row remains hidden by v_tool_events.
    Ok(())
}

fn for_ids(conn: &Connection, ids: &str) -> rusqlite::Result<HashMap<String, SpanUsageView>> {
    let mut stmt = conn.prepare(
        "SELECT span_id, tokens_in, tokens_out, tokens_cached, source_seq, occurred_at
         FROM span_usage WHERE span_id IN (SELECT value FROM json_each(?1))",
    )?;
    let rows = stmt.query_map([ids], |row| Ok((row.get(0)?, decode(row, 1)?)))?;
    rows.collect()
}

pub(super) fn decode(row: &Row<'_>, start: usize) -> rusqlite::Result<SpanUsageView> {
    Ok(SpanUsageView {
        tokens_in: read_optional_count(row, start)?,
        tokens_out: read_optional_count(row, start + 1)?,
        tokens_cached: read_optional_count(row, start + 2)?,
        source_seq: read_optional_count(row, start + 3)?,
        occurred_at: row.get(start + 4)?,
    })
}
