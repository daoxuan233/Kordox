use base64::{engine::general_purpose::STANDARD, Engine as _};
use rusqlite::{params, Connection, Row};
use serde_json::Value;

use crate::{
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{Page, ShapeType, SpanToolEvent},
    storage::{db::db_error, Storage},
};

use super::{
    bind_count, encode_json, encode_tag, not_found, read_optional_count, read_optional_json,
    read_tag,
};

pub(super) const EVENT_COLUMNS: &str =
    "id, span_id, shape_type, title, target, duration_ms, tokens_in, tokens_out,
     usage_raw_json, detail_text, source_seq, occurred_at";

#[derive(Clone)]
pub struct ToolEvent {
    pub shape_type: ShapeType,
    pub title: String,
    pub target: Option<String>,
    pub duration_ms: Option<u64>,
    pub tokens_in: Option<u64>,
    pub tokens_out: Option<u64>,
    pub usage_raw: Option<Value>,
    pub detail_text: Option<String>,
    pub source_seq: Option<u64>,
    pub occurred_at: i64,
}

#[derive(Clone)]
pub struct ToolEventRecord {
    pub id: String,
    pub span_id: String,
    pub event: ToolEvent,
}

impl Storage {
    pub async fn append_tool_events(
        &self,
        span_id: &str,
        events: Vec<ToolEvent>,
    ) -> Result<Vec<ToolEventRecord>, AppError> {
        let span_id = span_id.to_owned();
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let mut inserted = Vec::with_capacity(events.len());
            {
                let mut stmt = tx
                    .prepare_cached(
                        "INSERT INTO tool_events
                        (id, span_id, shape_type, title, target, duration_ms, tokens_in, tokens_out,
                         usage_raw_json, detail_text, source_seq, occurred_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                    )
                    .map_err(db_error)?;
                for event in events {
                    let id = new_id();
                    let usage = event.usage_raw.as_ref().map(encode_json).transpose()?;
                    stmt.execute(params![
                        id,
                        span_id,
                        encode_tag(event.shape_type)?,
                        event.title,
                        event.target,
                        event.duration_ms.map(bind_count).transpose()?,
                        event.tokens_in.map(bind_count).transpose()?,
                        event.tokens_out.map(bind_count).transpose()?,
                        usage,
                        event.detail_text,
                        event.source_seq.map(bind_count).transpose()?,
                        event.occurred_at
                    ])
                    .map_err(db_error)?;
                    inserted.push(ToolEventRecord {
                        id,
                        span_id: span_id.clone(),
                        event,
                    });
                }
            }
            tx.commit().map_err(db_error)?;
            Ok(inserted)
        })
        .await
    }

    /// M1 replay compatibility. M2 history uses list_tool_events_page, which never projects usage.
    pub async fn list_tool_events(&self, span_id: &str) -> Result<Vec<ToolEventRecord>, AppError> {
        let span_id = span_id.to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {EVENT_COLUMNS} FROM tool_events WHERE span_id = ?1
                 UNION ALL
                 SELECT 'usage:' || u.span_id, u.span_id, 'tool', 'Usage', NULL, NULL,
                        u.tokens_in, u.tokens_out, u.usage_raw_json, NULL, u.source_seq, u.occurred_at
                 FROM span_usage u JOIN execution_spans e ON e.id = u.span_id
                 WHERE u.span_id = ?1 AND u.origin = 'parser' AND u.legacy_tool_event_id IS NULL
                   AND NOT EXISTS (SELECT 1 FROM orchestration_runs r WHERE r.turn_id = e.turn_id)
                 ORDER BY occurred_at, id"
            )).map_err(db_error)?;
            let rows = stmt.query_map([span_id], decode).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }

    pub async fn list_tool_events_page(
        &self,
        span_id: &str,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<Page<SpanToolEvent>, AppError> {
        if !(1..=500).contains(&limit) {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "limit must be in 1..=500",
            ));
        }
        let cursor = cursor.map(parse_cursor).transpose()?;
        let span_id = span_id.to_owned();
        self.read(move |conn| {
            let tx = conn.unchecked_transaction().map_err(db_error)?;
            let exists = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM execution_spans WHERE id = ?1)",
                    [&span_id],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(db_error)?;
            if !exists {
                return Err(not_found("Span"));
            }
            let mut items = page_rows(&tx, &span_id, cursor, limit + 1)?;
            let truncated = items.len() > limit as usize;
            items.truncate(limit as usize);
            let next_cursor = items
                .last()
                .filter(|_| truncated)
                .map(|item| STANDARD.encode(format!("{}:{}", item.occurred_at, item.id)));
            tx.commit().map_err(db_error)?;
            Ok(Page {
                items,
                next_cursor,
                truncated,
            })
        })
        .await
    }
}

fn parse_cursor(cursor: &str) -> Result<(i64, String), AppError> {
    let invalid = || AppError::new(ErrorCode::InvalidArgument, "Invalid tool event cursor");
    let bytes = STANDARD.decode(cursor).map_err(|_| invalid())?;
    let text = String::from_utf8(bytes).map_err(|_| invalid())?;
    let (time, id) = text.split_once(':').ok_or_else(invalid)?;
    if id.is_empty() {
        return Err(invalid());
    }
    Ok((time.parse().map_err(|_| invalid())?, id.to_owned()))
}

fn page_rows(
    conn: &Connection,
    span_id: &str,
    cursor: Option<(i64, String)>,
    limit: u32,
) -> Result<Vec<SpanToolEvent>, AppError> {
    let mut stmt = conn
        .prepare_cached(&format!(
            "SELECT {EVENT_COLUMNS} FROM v_tool_events WHERE span_id = ?1 {}
         ORDER BY occurred_at, id LIMIT ?2",
            if cursor.is_some() {
                "AND (occurred_at, id) > (?3, ?4)"
            } else {
                ""
            },
        ))
        .map_err(db_error)?;
    let rows = if let Some((time, id)) = cursor {
        stmt.query_map(params![span_id, limit, time, id], decode_page)
    } else {
        stmt.query_map(params![span_id, limit], decode_page)
    }
    .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

fn decode_page(row: &Row<'_>) -> rusqlite::Result<SpanToolEvent> {
    let detail_text = row.get::<_, Option<String>>(9)?;
    let detail = detail_text
        .as_deref()
        .and_then(|text| serde_json::from_str::<Value>(text).ok());
    Ok(SpanToolEvent {
        id: row.get(0)?,
        span_id: row.get(1)?,
        shape: read_tag(row, 2)?,
        title: row.get(3)?,
        target: row.get(4)?,
        duration_ms: read_optional_count(row, 5)?,
        tokens_in: read_optional_count(row, 6)?,
        tokens_out: read_optional_count(row, 7)?,
        ok: detail
            .as_ref()
            .and_then(|json| json.get("ok"))
            .and_then(Value::as_bool),
        call_id: detail
            .as_ref()
            .and_then(|json| json.get("callId"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        source_seq: read_optional_count(row, 10)?,
        occurred_at: row.get(11)?,
        detail: detail_text,
    })
}

pub(super) fn decode(row: &Row<'_>) -> rusqlite::Result<ToolEventRecord> {
    Ok(ToolEventRecord {
        id: row.get(0)?,
        span_id: row.get(1)?,
        event: ToolEvent {
            shape_type: read_tag(row, 2)?,
            title: row.get(3)?,
            target: row.get(4)?,
            duration_ms: read_optional_count(row, 5)?,
            tokens_in: read_optional_count(row, 6)?,
            tokens_out: read_optional_count(row, 7)?,
            usage_raw: read_optional_json(row, 8)?,
            detail_text: row.get(9)?,
            source_seq: read_optional_count(row, 10)?,
            occurred_at: row.get(11)?,
        },
    })
}
