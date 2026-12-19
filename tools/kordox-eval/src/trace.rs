use std::collections::BTreeMap;
use std::fmt;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;

use ring::digest;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{self_check, Rejection};

pub const FORMAT: &str = "kordox-rollout/v1";
pub const REDACTION_VERSION: u32 = 1;
pub const EVENT_SCHEMA_VERSION: u64 = 1;
pub const MAX_LINE_BYTES: usize = 16 * 1024;
pub const MAX_TRACE_BYTES: usize = 1024 * 1024;
pub const MAX_FIXTURE_BYTES: usize = 256 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    TooLarge,
    LineTooLong(usize),
    Invalid {
        line: usize,
        field: &'static str,
    },
    Rejected(Rejection),
    InvalidTarget,
    Io {
        operation: &'static str,
        kind: io::ErrorKind,
    },
    Unsupported {
        line: usize,
        field: &'static str,
    },
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge => write!(f, "trace exceeds {MAX_TRACE_BYTES} bytes"),
            Self::LineTooLong(line) => write!(f, "line {line} exceeds {MAX_LINE_BYTES} bytes"),
            Self::Invalid { line, field } => write!(f, "line {line}: invalid {field}"),
            Self::Rejected(hit) => write!(f, "line {}: rejected by {}", hit.line, hit.rule_id),
            Self::InvalidTarget => f.write_str("expected a single trace filename"),
            Self::Io { operation, kind } => write!(f, "{operation}: {kind}"),
            Self::Unsupported { line, field } => write!(f, "line {line}: unsupported {field}"),
        }
    }
}

impl std::error::Error for Error {}

pub(crate) fn io_error(operation: &'static str, err: &io::Error) -> Error {
    Error::Io {
        operation,
        kind: err.kind(),
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Header {
    pub format: String,
    pub redaction: u32,
    pub kordox: String,
    pub template: Template,
    pub engine: String,
    pub drivers: Vec<Driver>,
    pub model_aliases: Vec<String>,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub synthetic: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Template {
    pub id: String,
    pub sha256: String,
    pub builtin: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Driver {
    pub id: String,
    pub version: String,
}

pub struct Trace {
    pub header: Header,
    pub records: Vec<Value>,
}

pub fn sha256(bytes: &[u8]) -> String {
    hex::encode(digest::digest(&digest::SHA256, bytes))
}

fn nonempty(text: &str) -> bool {
    !text.trim().is_empty()
}

fn is_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub(crate) fn invalid(line: usize, field: &'static str) -> Error {
    Error::Invalid { line, field }
}

fn header_valid(header: &Header) -> bool {
    let public_metadata = |s: &str| {
        nonempty(s)
            && !s.contains('@')
            && !["acct:", "dev:", "scope:"]
                .iter()
                .any(|tag| s.contains(tag))
    };
    header.format == FORMAT
        && header.redaction > 0
        && public_metadata(&header.kordox)
        && public_metadata(&header.template.id)
        && is_hash(&header.template.sha256)
        && public_metadata(&header.engine)
        && header.model_aliases.iter().all(|s| public_metadata(s))
        && header
            .drivers
            .iter()
            .all(|d| public_metadata(&d.id) && public_metadata(&d.version))
}

pub(crate) fn lines(text: &str) -> impl Iterator<Item = (usize, &str)> {
    text.split_terminator('\n')
        .enumerate()
        .map(|(i, s)| (i + 1, s))
}

fn check_decoded(value: &Value, line: usize) -> Result<(), Error> {
    let check = |s: &str| {
        if let Some(hit) = self_check(s) {
            Err(Error::Rejected(Rejection { line, ..hit }))
        } else {
            Ok(())
        }
    };
    match value {
        Value::Object(fields) => {
            for (key, value) in fields {
                check(key)?;
                check_decoded(value, line)?;
            }
        }
        Value::Array(items) => {
            for item in items {
                check_decoded(item, line)?;
            }
        }
        Value::String(s) => check(s)?,
        _ => (),
    }
    Ok(())
}

pub fn validate(bytes: &[u8]) -> Result<Trace, Error> {
    if bytes.len() > MAX_TRACE_BYTES {
        return Err(Error::TooLarge);
    }
    let text = std::str::from_utf8(bytes).map_err(|err| {
        let line = 1 + bytes[..err.valid_up_to()]
            .iter()
            .filter(|&&b| b == b'\n')
            .count();
        invalid(line, "UTF-8")
    })?;
    for (line, raw) in lines(text) {
        if raw.len() > MAX_LINE_BYTES {
            return Err(Error::LineTooLong(line));
        }
        if raw.trim().is_empty() || raw.contains('\r') {
            return Err(invalid(line, "LF-delimited JSON object"));
        }
    }
    if let Some(hit) = self_check(text) {
        return Err(Error::Rejected(hit));
    }
    let mut rows = lines(text);
    let (_, raw_header) = rows.next().ok_or_else(|| invalid(1, "header"))?;
    let header: Header = serde_json::from_str(raw_header).map_err(|_| invalid(1, "header"))?;
    let header_value: Value = serde_json::from_str(raw_header).map_err(|_| invalid(1, "header"))?;
    check_decoded(&header_value, 1)?;
    if !header_valid(&header) {
        return Err(invalid(1, "header metadata"));
    }

    let mut prev_seq = 0;
    let mut records = Vec::new();
    for (line, raw) in rows {
        let row: Value = serde_json::from_str(raw).map_err(|_| invalid(line, "JSON"))?;
        check_decoded(&row, line)?;
        let valid_str = |field: &str| row[field].as_str().is_some_and(nonempty);
        let valid = match row["t"].as_str() {
            Some("event") => {
                let seq = row["seq"]
                    .as_u64()
                    .filter(|&n| n > prev_seq)
                    .ok_or_else(|| invalid(line, "event.seq"))?;
                prev_seq = seq;
                valid_str("kind")
                    && row["schemaVersion"].as_u64().is_some_and(|n| n > 0)
                    && row["payload"].is_object()
            }
            Some("parser") => valid_str("kind") && row["payload"].is_object(),
            Some("prompt") => {
                row["sha256"].as_str().is_some_and(is_hash)
                    && row.get("text").is_none_or(Value::is_string)
            }
            Some("output") => row["summary"].is_string(),
            Some("review") => valid_str("conclusion"),
            Some(other) => nonempty(other),
            None => false,
        };
        if !valid {
            return Err(invalid(line, "record"));
        }
        records.push(row);
    }
    Ok(Trace { header, records })
}

pub fn load(path: &Path) -> Result<Trace, Error> {
    let file = File::open(path).map_err(|err| io_error("open trace", &err))?;
    let mut bytes = Vec::new();
    file.take((MAX_TRACE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|err| io_error("read trace", &err))?;
    validate(&bytes)
}

#[derive(Default)]
pub(crate) struct Buffer {
    bytes: Vec<u8>,
    line_start: usize,
    line: usize,
    exceeded: Option<Error>,
}

impl Buffer {
    pub(crate) fn push(&mut self, value: &impl Serialize) -> Result<(), Error> {
        self.line += 1;
        self.line_start = self.bytes.len();
        if serde_json::to_writer(&mut *self, value).is_err() {
            return Err(self
                .exceeded
                .take()
                .unwrap_or_else(|| invalid(self.line, "serialization")));
        }
        if self.bytes.len() == MAX_TRACE_BYTES {
            return Err(Error::TooLarge);
        }
        self.bytes.push(b'\n');
        Ok(())
    }

    pub(crate) fn into_bytes(self) -> Vec<u8> {
        self.bytes
    }
}

impl Write for Buffer {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let total = self.bytes.len().saturating_add(buf.len());
        self.exceeded = if total > MAX_TRACE_BYTES {
            Some(Error::TooLarge)
        } else if total - self.line_start > MAX_LINE_BYTES {
            Some(Error::LineTooLong(self.line))
        } else {
            self.bytes.extend_from_slice(buf);
            return Ok(buf.len());
        };
        Err(io::ErrorKind::InvalidData.into())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn known_kind(kind: &str) -> bool {
    matches!(
        kind,
        "run.started"
            | "run.interrupted"
            | "run.resumed"
            | "run.imported"
            | "run.finished"
            | "plan.event"
            | "step.queued"
            | "step.dispatched"
            | "step.withheld"
            | "step.session_bound"
            | "step.completed"
            | "step.failed"
            | "step.checkpointed"
            | "quota.cooled"
            | "quota.cleared"
            | "seat.switched"
            | "decision.opened"
            | "decision.resolved"
            | "budget.warned"
            | "budget.exceeded"
            | "budget.raised"
            | "budget.unlimited"
            | "verify.started"
            | "verify.finished"
            | "harvest.recorded"
            | "snapshot"
            | "usage.recorded"
    )
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metrics<'a> {
    pub engine_known: bool,
    pub pass_rate: Option<f64>,
    pub completed_runs: u32,
    pub passed_runs: u32,
    pub review_rounds: u32,
    pub decisions: u32,
    pub usage_events: u32,
    pub input_tokens: u128,
    pub output_tokens: u128,
    pub total_tokens: u128,
    pub cost_micros: u128,
    pub elapsed_ms: Option<u128>,
    pub event_kinds: BTreeMap<&'a str, u32>,
    pub unknown_event_kinds: BTreeMap<&'a str, u32>,
    pub unknown_row_types: BTreeMap<&'a str, u32>,
    pub newer_schema_events: u32,
}

impl Trace {
    fn known_engine(&self) -> bool {
        matches!(self.header.engine.as_str(), "graph" | "standard")
    }

    pub fn replay_compatibility(&self) -> Result<(), Error> {
        let unsupported = |line, field| Error::Unsupported { line, field };
        if !self.known_engine() {
            return Err(unsupported(1, "engine"));
        }
        for (index, row) in self.records.iter().enumerate() {
            match row["t"].as_str() {
                Some("event") => {
                    if row["schemaVersion"].as_u64().unwrap_or_default() > EVENT_SCHEMA_VERSION {
                        return Err(unsupported(index + 2, "event.schemaVersion"));
                    }
                    if !row["kind"].as_str().is_some_and(known_kind) {
                        return Err(unsupported(index + 2, "event.kind"));
                    }
                }
                Some("parser" | "prompt" | "output" | "review") => (),
                _ => return Err(unsupported(index + 2, "row type")),
            }
        }
        Ok(())
    }

    pub fn metrics(&self) -> Metrics<'_> {
        let mut m = Metrics {
            engine_known: self.known_engine(),
            ..Metrics::default()
        };
        for row in &self.records {
            match row["t"].as_str() {
                Some("review") => m.review_rounds += 1,
                Some("event") => {
                    let Some(kind) = row["kind"].as_str() else {
                        continue;
                    };
                    *m.event_kinds.entry(kind).or_default() += 1;
                    let known = known_kind(kind);
                    if !known {
                        *m.unknown_event_kinds.entry(kind).or_default() += 1;
                    }
                    let newer =
                        row["schemaVersion"].as_u64().unwrap_or_default() > EVENT_SCHEMA_VERSION;
                    m.newer_schema_events += u32::from(newer);
                    if newer || !known {
                        continue;
                    }
                    let payload = &row["payload"];
                    match kind {
                        "decision.opened" => m.decisions += 1,
                        "usage.recorded" => {
                            m.usage_events += 1;
                            m.input_tokens +=
                                u128::from(payload["inputTokens"].as_u64().unwrap_or_default());
                            m.output_tokens +=
                                u128::from(payload["outputTokens"].as_u64().unwrap_or_default());
                            m.cost_micros +=
                                u128::from(payload["costMicros"].as_u64().unwrap_or_default());
                        }
                        "run.finished" => {
                            if let Some(state @ ("completed" | "failed" | "cancelled")) =
                                payload["state"].as_str()
                            {
                                m.completed_runs += 1;
                                m.passed_runs += u32::from(state == "completed");
                            }
                            if let Some(elapsed) = payload["elapsedMs"].as_u64() {
                                *m.elapsed_ms.get_or_insert(0) += u128::from(elapsed);
                            }
                        }
                        _ => (),
                    }
                }
                Some("parser" | "prompt" | "output") | None => (),
                Some(other) => *m.unknown_row_types.entry(other).or_default() += 1,
            }
        }
        m.total_tokens = m.input_tokens + m.output_tokens;
        m.pass_rate =
            (m.completed_runs > 0).then(|| f64::from(m.passed_runs) / f64::from(m.completed_runs));
        m
    }
}
