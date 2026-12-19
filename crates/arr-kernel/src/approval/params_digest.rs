//! Canonical request intent, independent of transport authentication and confirmation.
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::confirm::canonical_json;
use crate::error::{AppError, ErrorCode};

pub fn normalize(method: &str, params: &Value) -> Result<Value, AppError> {
    let invalid = || AppError::new(ErrorCode::InvalidArgument, "Invalid Companion parameters");
    let paths = match method {
        "merge.apply" | "merge.queue.apply" => Some("approvedOutOfScopePaths"),
        "run.start" | "orch.start" => Some("refs"),
        "companion.hello"
        | "companion.paths"
        | "companion.ping"
        | "inbox.list"
        | "inbox.subscribe"
        | "evidence.get"
        | "merge.preview"
        | "merge.queue.get"
        | "race.report.get"
        | "memory.candidates.list"
        | "memory.candidate.resolve"
        | "project.list"
        | "project.files.search"
        | "session.list"
        | "run.stop"
        | "decision.resolve"
        | "merge.rollback"
        | "worktree.discard"
        | "push.register"
        | "device.self_revoke"
        | "device.webauthn_register" => None,
        _ => return Err(invalid()),
    };
    let mut normalized = params.clone();
    let map = normalized.as_object_mut().ok_or_else(invalid)?;
    // Digest callers may not have a complete wire envelope yet. Reject unknown
    // M4 fields before stripping nulls; required fields are checked by the codec.
    let fields: &[&str] = match method {
        "merge.preview" => &[
            "runId",
            "taskCardId",
            "attempt",
            "targetWorktreeId",
            "cursor",
            "batchId",
        ],
        "merge.queue.get" => &["projectId", "targetWorktreeId", "cursor"],
        "merge.queue.apply" => &[
            "queueId",
            "batchId",
            "expectedBatchDigest",
            "expectedTargetHead",
            "expectedTargetState",
            "idempotencyKey",
            "approvedOutOfScopePaths",
            "confirm",
            "auth",
        ],
        "race.report.get" => &["runId"],
        "memory.candidates.list" => &["projectId", "cursor"],
        "memory.candidate.resolve" => &["candidateId", "scope", "idempotencyKey", "auth"],
        _ => &[],
    };
    if !fields.is_empty() && map.keys().any(|key| !fields.contains(&key.as_str())) {
        return Err(invalid());
    }
    map.remove("auth");
    map.remove("confirm");
    if let Some(key) = paths {
        let mut items = match map.remove(key) {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) if items.iter().all(Value::is_string) => items,
            _ => return Err(invalid()),
        };
        // Path sets use UTF-8 byte order, unlike JCS object keys (UTF-16).
        items.sort_unstable_by(|a, b| a.as_str().cmp(&b.as_str()));
        items.dedup();
        map.insert(key.into(), Value::Array(items));
    }
    strip_null_keys(&mut normalized);
    Ok(normalized)
}

fn strip_null_keys(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.retain(|_, v| !v.is_null());
            map.values_mut().for_each(strip_null_keys);
        }
        Value::Array(items) => items.iter_mut().for_each(strip_null_keys),
        _ => {}
    }
}

pub fn params_digest(method: &str, params: &Value) -> Result<[u8; 32], AppError> {
    Ok(Sha256::new()
        .chain_update(b"kordox.ccp.params.v1\x1f")
        .chain_update(canonical_json(&normalize(method, params)?)?)
        .finalize()
        .into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;
    const FILE: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/v12_m2/params-digest-v1.json"
    );

    // Preserve original number spellings in the input, not just their parsed values.
    fn vectors() -> Result<String> {
        let cases = [
            (
                "paths",
                "merge.apply",
                r#"{"approvedOutOfScopePaths":["z","a","z"],"auth":{"sig":"ignore"},"confirm":{"digest":"ignore"}}"#,
            ),
            (
                "removed",
                "merge.apply",
                r#"{"approvedOutOfScopePaths":["a"]}"#,
            ),
            ("missing", "run.start", r#"{}"#),
            ("null", "run.start", r#"{"refs":null}"#),
            ("utf8", "orch.start", r#"{"refs":["😀","｡","😀"]}"#),
            (
                "nested",
                "decision.resolve",
                r#"{"note":null,"options":{"missing":null,"auth":1,"items":[null,{"remove":null}]}}"#,
            ),
            ("numbers", "orch.start", r#"{"numbers":[1.0,1e21,-0]}"#),
        ];
        let mut rows = Vec::new();
        for (name, method, raw) in cases {
            let params = serde_json::from_str(raw)?;
            let normalized = canonical_json(&normalize(method, &params)?)?;
            let digest = hex::encode(params_digest(method, &params)?);
            rows.push(format!(
                r#"  {{"name":"{name}","method":"{method}","params":{raw},"normalized":{normalized},"params_digest_hex":"{digest}"}}"#
            ));
        }
        Ok(format!(
            "{{\"schema\":\"kordox.ccp-params/1\",\"cases\":[\n{}\n]}}\n",
            rows.join(",\n")
        ))
    }

    #[test]
    fn exact_vectors_and_invalid_requests() -> Result {
        assert_eq!(
            vectors()?,
            std::fs::read_to_string(FILE)?.replace("\r\n", "\n")
        );
        for (method, value) in [
            ("run.start", json!({"refs":[null]})),
            ("merge.apply", json!({"approvedOutOfScopePaths":"a"})),
            ("orch.start", json!({"refs":[1]})),
            ("unknown", json!({})),
        ] {
            assert!(
                matches!(normalize(method, &value), Err(e) if e.code == ErrorCode::InvalidArgument)
            );
        }
        Ok(())
    }

    #[test]
    #[ignore = "only regenerate after a protocol change"]
    fn regenerate_params_digest_vectors() -> Result {
        Ok(std::fs::write(FILE, vectors()?)?)
    }
}
