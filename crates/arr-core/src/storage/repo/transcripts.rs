use rusqlite::{params, types::ValueRef, Connection};
use sha2::{Digest, Sha256};

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{TranscriptLine, TranscriptPageRes, TranscriptStream, TRANSCRIPT_PAGE_MAX},
    runner::contract::RawLine,
    storage::{db::db_error, Storage},
};

use super::{bind_count, not_found, read_count, read_tag, spans::inactive_or_missing};

pub struct TranscriptEntry {
    line: TranscriptLine,
    raw_bytes: Option<Vec<u8>>,
}

impl TranscriptEntry {
    pub fn from_raw(seq: u64, raw: RawLine) -> Self {
        let terminated = raw.bytes.ends_with(b"\n");
        let body = raw.bytes.strip_suffix(b"\n").unwrap_or(&raw.bytes);
        let (text, lossy) = match std::str::from_utf8(body) {
            Ok(text) => (text.to_owned(), false),
            Err(_) => (String::from_utf8_lossy(body).into_owned(), true),
        };
        Self {
            line: TranscriptLine {
                seq,
                stream: raw.stream,
                text,
                lossy,
                received_at: raw.received_at,
            },
            // With no separate newline flag in the schema, retain the bytes of unterminated lines.
            raw_bytes: (lossy || !terminated).then_some(raw.bytes),
        }
    }
}

impl Storage {
    /// Append the caller's sequence numbers atomically; a duplicate rolls back the whole batch.
    /// Returns the span's new total line count.
    pub async fn append_transcript(
        &self,
        span_id: &str,
        lines: Vec<TranscriptEntry>,
    ) -> Result<u64, AppError> {
        let span_id = span_id.to_owned();
        self.write(move |conn| {
            if lines.is_empty() {
                return conn.query_row(
                    "SELECT transcript_lines FROM execution_spans WHERE id = ?1",
                    [span_id],
                    |row| read_count(row, 0),
                ).map_err(|err| match err {
                    rusqlite::Error::QueryReturnedNoRows => not_found("Span"),
                    err => db_error(err),
                });
            }
            let tx = conn.transaction().map_err(db_error)?;
            let total = tx.query_row(
                "UPDATE execution_spans SET transcript_lines = transcript_lines + ?2, rev = rev + 1
                 WHERE id = ?1 AND state IN ('queued', 'running', 'waiting_user')
                 RETURNING transcript_lines",
                params![span_id, bind_count(lines.len() as u64)?],
                |row| read_count(row, 0),
            ).map_err(|err| match err {
                rusqlite::Error::QueryReturnedNoRows => inactive_or_missing(&tx, &span_id),
                err => db_error(err),
            })?;
            {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO agent_transcripts (span_id, seq, stream, line, raw_bytes, lossy_utf8, received_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
                ).map_err(db_error)?;
                for entry in lines {
                    let stream = match entry.line.stream {
                        TranscriptStream::Stdout => "stdout",
                        TranscriptStream::Stderr => "stderr",
                        TranscriptStream::Meta => "meta",
                    };
                    stmt.execute(params![span_id, bind_count(entry.line.seq)?, stream, entry.line.text,
                        entry.raw_bytes, entry.line.lossy, entry.line.received_at]).map_err(db_error)?;
                }
            }
            tx.commit().map_err(db_error)?;
            Ok(total)
        }).await
    }

    pub async fn recompute_transcript_sha(&self, span_id: &str) -> Result<String, AppError> {
        let span_id = span_id.to_owned();
        self.read(move |conn| {
            let tx = conn.unchecked_transaction().map_err(db_error)?;
            require_span(&tx, &span_id)?;
            let sha = hash_stdout(&tx, &span_id).map_err(db_error)?;
            tx.commit().map_err(db_error)?;
            Ok(sha)
        })
        .await
    }

    pub async fn transcript_page(
        &self,
        span_id: &str,
        after_seq: Option<u64>,
        limit: u32,
    ) -> Result<TranscriptPageRes, AppError> {
        if !(1..=TRANSCRIPT_PAGE_MAX).contains(&limit) {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Invalid transcript page limit",
            ));
        }
        let span_id = span_id.to_owned();
        self.read(move |conn| {
            let tx = conn.unchecked_transaction().map_err(db_error)?;
            require_span(&tx, &span_id)?;
            let mut lines =
                {
                    let after = after_seq
                        .map(i64::try_from)
                        .transpose()
                        .map_err(|_| {
                            AppError::new(ErrorCode::InvalidArgument, "Invalid transcript cursor")
                        })?
                        .unwrap_or(-1);
                    let mut stmt = tx.prepare_cached(
                    "SELECT seq, stream, line, lossy_utf8, received_at FROM agent_transcripts
                     WHERE span_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3"
                ).map_err(db_error)?;
                    let rows = stmt
                        .query_map(params![span_id, after, limit + 1], |row| {
                            Ok(TranscriptLine {
                                seq: read_count(row, 0)?,
                                stream: read_tag(row, 1)?,
                                text: row.get(2)?,
                                lossy: row.get(3)?,
                                received_at: row.get(4)?,
                            })
                        })
                        .map_err(db_error)?;
                    rows.collect::<rusqlite::Result<Vec<_>>>()
                        .map_err(db_error)?
                };
            tx.commit().map_err(db_error)?;
            let eof = lines.len() <= limit as usize;
            lines.truncate(limit as usize);
            let last_seq = lines.last().map_or(after_seq.unwrap_or(0), |line| line.seq);
            Ok(TranscriptPageRes {
                lines,
                last_seq,
                eof,
            })
        })
        .await
    }
}

fn require_span(conn: &Connection, span_id: &str) -> Result<(), AppError> {
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM execution_spans WHERE id = ?1)",
            [span_id],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if exists {
        Ok(())
    } else {
        Err(not_found("Span"))
    }
}

pub(super) fn hash_stdout(conn: &Connection, span_id: &str) -> rusqlite::Result<String> {
    let mut stmt = conn.prepare_cached(
        "SELECT line, raw_bytes FROM agent_transcripts
         WHERE span_id = ?1 AND stream = 'stdout' ORDER BY seq",
    )?;
    let mut rows = stmt.query([span_id])?;
    let mut hash = Sha256::new();
    while let Some(row) = rows.next()? {
        match row.get_ref(1)? {
            ValueRef::Blob(raw) => hash.update(raw),
            ValueRef::Null => {
                let line = row.get_ref(0)?;
                let ValueRef::Text(utf8) = line else {
                    return Err(rusqlite::Error::InvalidColumnType(
                        0,
                        "line".into(),
                        line.data_type(),
                    ));
                };
                hash.update(utf8);
                hash.update(b"\n");
            }
            value => {
                return Err(rusqlite::Error::InvalidColumnType(
                    1,
                    "raw_bytes".into(),
                    value.data_type(),
                ))
            }
        }
    }
    Ok(hex::encode(hash.finalize()))
}
