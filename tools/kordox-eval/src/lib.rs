#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

mod gate;
mod rules;
mod trace;

pub use gate::{record, RecordOutcome, RecordingPolicy, RedactionKey};
pub use rules::{self_check, Rejection, OSS_RULES_SHA256, SECRET_RULES_SHA256};
pub use trace::{
    load, sha256, validate, Driver, Error, Header, Metrics, Template, Trace, EVENT_SCHEMA_VERSION,
    FORMAT, MAX_FIXTURE_BYTES, MAX_LINE_BYTES, MAX_TRACE_BYTES, REDACTION_VERSION,
};
