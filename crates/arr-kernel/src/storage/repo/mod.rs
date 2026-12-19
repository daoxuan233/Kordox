pub mod approval_audit;
pub mod artifacts;
pub mod audit_logs;
pub mod board;
pub mod card_verifications;
pub mod card_worktrees;
pub mod cli_probes;
pub(crate) mod cnp_tasks;
pub(crate) mod companion_devices;
pub(crate) mod companion_outbox;
pub(crate) mod companion_pairings;
pub(crate) mod companion_push_subscriptions;
pub(crate) mod companion_sessions;
pub(crate) mod companion_settings;
pub mod consents;
pub mod context_bundles;
pub mod contracts;
pub mod custom_drivers;
pub mod decisions;
pub mod devices;
pub mod evidence;
pub mod exe_caps;
pub mod harvest_findings;
pub mod legacy_iso_refs;
pub mod m4_cleanup;
pub(crate) mod m4_worktrees;
pub use m4_worktrees::SandboxMergeRecord;
pub mod memory;
pub mod merge_queue;
pub mod orchestration;
pub mod policy;
pub mod projects;
pub mod quota_cooldowns;
pub mod race;
pub mod reviews;
pub mod rollout_traces;
pub mod run_event_blobs;
pub mod run_events;
pub(crate) mod sandbox_merges;
pub mod sandbox_outputs;
pub mod sessions;
pub mod settings;
pub mod slot_seats;
pub mod span_usage;
pub mod spans;
pub mod task_cards;
pub mod tool_events;
pub mod transcripts;
pub mod turns;
pub mod verify_profiles;
pub mod workflow_templates;

use rusqlite::{types::Type, Row};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;

use crate::error::{AppError, ErrorCode};

use super::db::db_unavailable;

fn encode_json(value: &impl Serialize) -> Result<String, AppError> {
    serde_json::to_string(value).map_err(|_| db_unavailable("Could not encode a database value"))
}

fn encode_tag(value: impl Serialize) -> Result<String, AppError> {
    match serde_json::to_value(value) {
        Ok(Value::String(tag)) => Ok(tag),
        _ => Err(db_unavailable("Could not encode a database tag")),
    }
}

fn read_json<T: DeserializeOwned>(row: &Row<'_>, index: usize) -> rusqlite::Result<T> {
    decode_json(&row.get::<_, String>(index)?).map_err(|err| invalid_text(index, err))
}

fn read_optional_json<T: DeserializeOwned>(
    row: &Row<'_>,
    index: usize,
) -> rusqlite::Result<Option<T>> {
    row.get::<_, Option<String>>(index)?
        .map(|json| decode_json(&json).map_err(|err| invalid_text(index, err)))
        .transpose()
}

fn decode_json<T: DeserializeOwned>(json: &str) -> serde_json::Result<T> {
    serde_json::from_str(json)
}

fn read_tag<T: DeserializeOwned>(row: &Row<'_>, index: usize) -> rusqlite::Result<T> {
    decode_tag(row.get(index)?).map_err(|err| invalid_text(index, err))
}

fn read_optional_tag<T: DeserializeOwned>(
    row: &Row<'_>,
    index: usize,
) -> rusqlite::Result<Option<T>> {
    row.get::<_, Option<String>>(index)?
        .map(|tag| decode_tag(tag).map_err(|err| invalid_text(index, err)))
        .transpose()
}

fn decode_tag<T: DeserializeOwned>(tag: String) -> serde_json::Result<T> {
    serde_json::from_value(Value::String(tag))
}

fn invalid_text(index: usize, error: serde_json::Error) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(index, Type::Text, Box::new(error))
}

fn bind_count(value: u64) -> Result<i64, AppError> {
    i64::try_from(value).map_err(|_| {
        AppError::new(
            ErrorCode::InvalidArgument,
            "Value exceeds SQLite integer range",
        )
    })
}

pub(super) fn read_count(row: &Row<'_>, index: usize) -> rusqlite::Result<u64> {
    read_positive(row.get(index)?, index)
}

fn read_optional_count(row: &Row<'_>, index: usize) -> rusqlite::Result<Option<u64>> {
    row.get::<_, Option<i64>>(index)?
        .map(|value| read_positive(value, index))
        .transpose()
}

fn read_positive(value: i64, index: usize) -> rusqlite::Result<u64> {
    u64::try_from(value).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(index, value))
}

fn not_found(entity: &'static str) -> AppError {
    AppError::new(ErrorCode::NotFound, format!("{entity} was not found"))
}

fn require_changed(count: usize, entity: &'static str) -> Result<(), AppError> {
    if count == 0 {
        Err(not_found(entity))
    } else {
        Ok(())
    }
}
