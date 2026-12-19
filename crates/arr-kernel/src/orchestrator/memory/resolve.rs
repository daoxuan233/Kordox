use arr_kernel_api::{ActorContext, ActorKind, AppError, AuditOutcome, ErrorCode};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{candidates::render_item_file, invalid, sha};
use crate::{
    approval::guard::{Action, Guard},
    clock::now_utc_ms,
    ids::new_id,
    ipc::dto::{MemoryResolveReceipt, MemoryScope, MemorySyncState},
    storage::{
        repo::{
            approval_audit::{db_error, encode_tag},
            memory::ActiveMemoryItem,
        },
        Storage,
    },
};

fn replayed() -> AppError {
    AppError::new(
        ErrorCode::RequestReplayed,
        "Memory resolution does not match the original request",
    )
}

fn rule_id(tx: &Transaction<'_>, project: &str, candidate: &str) -> Result<String, AppError> {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let hash = Sha256::new()
        .chain_update(project)
        .chain_update(candidate)
        .finalize();
    // Each non-overlapping window consumes four RFC 4648 symbols (20 bits).
    let mut acc = 0u32;
    let mut bits = 0;
    for byte in hash {
        acc = (acc << 8) | u32::from(byte);
        bits += 8;
        if bits >= 20 {
            bits -= 20;
            let mut id = String::from("R-");
            for offset in [15, 10, 5, 0] {
                id.push(ALPHABET[((acc >> (bits + offset)) & 31) as usize] as char);
            }
            if !tx
                .query_row("SELECT EXISTS(SELECT 1 FROM repo_memory_items WHERE project_id=?1 AND rule_id=?2)", [project, &id], |r| {
                    r.get::<_, bool>(0)
                })
                .map_err(db_error)?
            {
                return Ok(id);
            }
        }
    }
    Err(invalid("Memory rule ID collision"))
}

struct Candidate {
    project: String,
    capture: String,
    kind: String,
    prefix: String,
    payload: String,
    pending: bool,
}

fn insert(
    tx: &Transaction<'_>,
    candidate: &str,
    row: &Candidate,
    scope: MemoryScope,
    now: i64,
) -> Result<String, AppError> {
    let rule = rule_id(tx, &row.project, candidate)?;
    let file_path = match row.kind.as_str() {
        "soft_rule" => format!(".kordox/rules/{rule}.md"),
        "ast_grep_rule" => format!(".kordox/memory/ast-grep/{rule}.yml"),
        "regression_test" => serde_json::from_str::<Value>(&row.payload)
            .ok()
            .and_then(|v| v["path"].as_str().map(str::to_owned))
            .ok_or_else(|| invalid("Missing test path"))?,
        _ => return Err(invalid("Unknown memory kind")),
    };
    let mut item = ActiveMemoryItem {
        id: new_id(),
        project_id: row.project.clone(),
        rule_id: rule,
        candidate_id: Some(candidate.into()),
        capture_id: Some(row.capture.clone()),
        kind: row.kind.clone(),
        scope_prefix: if matches!(scope, MemoryScope::Dir) {
            row.prefix.clone()
        } else {
            String::new()
        },
        file_path,
        content_sha256: String::new(),
        sync_state: "pending_sync".into(),
        created_at: now,
        payload_json: Some(row.payload.clone()),
        hit_count: 0,
        last_hit_at: None,
    };
    item.content_sha256 = sha(render_item_file(&item)?);
    tx.execute(
        "INSERT INTO repo_memory_items(id,project_id,rule_id,candidate_id,kind,scope_prefix,file_path,content_sha256,sync_state,state,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'pending_sync','active',?9)",
        params![
            item.id,
            item.project_id,
            item.rule_id,
            candidate,
            item.kind,
            item.scope_prefix,
            item.file_path,
            item.content_sha256,
            now
        ],
    )
    .map_err(db_error)?;
    Ok(item.id)
}

pub(crate) async fn resolve_candidate(
    db: &Storage,
    actor: ActorContext,
    candidate: String,
    scope: MemoryScope,
    key: Option<String>,
) -> Result<MemoryResolveReceipt, AppError> {
    let request = actor.request_id().ok_or_else(replayed)?.to_owned();
    if actor.kind() != ActorKind::User
        || !(16..=128).contains(&request.chars().count())
        || candidate.trim().is_empty()
        || key
            .as_ref()
            .is_some_and(|s| s.trim().is_empty() || s.len() > 128 || s.contains('\0'))
    {
        return Err(invalid("Invalid memory resolution"));
    }
    let channel = encode_tag(actor.channel())?;
    let resolution = encode_tag(scope)?;
    let fingerprint = sha(json!([candidate, scope, key]).to_string());
    let guard = Guard::new(actor, Action::MemoryCandidateResolve, candidate.clone());
    db.guarded(guard, move |g, tx| {
        let row = tx
            .query_row(
                "SELECT m.project_id,m.id,c.kind,c.path_prefix,c.payload_json,c.validation='valid' AND c.resolution='pending'
                 FROM repo_memory_candidates c JOIN repo_memory_captures m ON c.capture_id=m.id
                 JOIN projects p ON p.id=m.project_id AND p.archived_at IS NULL WHERE c.id=?1",
                [&candidate],
                |r| {
                    Ok(Candidate {
                        project: r.get(0)?,
                        capture: r.get(1)?,
                        kind: r.get(2)?,
                        prefix: r.get(3)?,
                        payload: r.get(4)?,
                        pending: r.get(5)?,
                    })
                },
            )
            .optional()
            .map_err(db_error)?
            .ok_or_else(|| invalid("Unknown memory candidate"))?;
        let prior = tx
            .query_row(
                "SELECT a.detail_json FROM repo_memory_candidates c JOIN approval_audit a ON a.seq=c.audit_seq
             WHERE c.request_id=?1 AND a.actor_device_id IS ?2 AND a.action='memory.candidate.resolve'
             AND a.outcome='succeeded' AND c.id=?3 AND c.resolution=?4",
                params![request, g.actor.device_id(), candidate, resolution],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(db_error)?;
        if let Some(detail) = prior {
            g.authorize_replay_scope(tx, Some(&row.project))?;
            let mut detail: Value = serde_json::from_str(&detail).map_err(|_| replayed())?;
            if detail["fingerprint"] != fingerprint {
                return Err(replayed());
            }
            return serde_json::from_value(detail["receipt"].take()).map_err(|_| replayed());
        }
        g.authorize(tx, Some(&row.project))?;
        if tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM repo_memory_candidates WHERE request_id=?1)
                OR EXISTS(SELECT 1 FROM approval_audit WHERE request_id=?1 AND actor_device_id IS ?2 AND outcome='succeeded')",
                params![request, g.actor.device_id()],
                |r| r.get::<_, bool>(0),
            )
            .map_err(db_error)?
        {
            return Err(replayed());
        }
        if !row.pending {
            return Err(invalid("Candidate is invalid or already resolved"));
        }
        let now = now_utc_ms();
        let item_id = match scope {
            MemoryScope::None => None,
            _ => Some(insert(tx, &candidate, &row, scope, now)?),
        };
        let receipt = MemoryResolveReceipt {
            candidate_id: candidate.clone(),
            resolution: scope,
            sync_state: item_id.as_ref().map(|_| MemorySyncState::PendingSync),
            item_id,
        };
        let seq = g.append(tx, AuditOutcome::Succeeded, json!({"fingerprint":fingerprint,"receipt":receipt}))?;
        let changed = tx
            .execute(
                "UPDATE repo_memory_candidates SET resolution=?2,resolved_channel=?3,resolved_at=?4,request_id=?5,audit_seq=?6
            WHERE id=?1 AND validation='valid' AND resolution='pending'",
                params![candidate, resolution, channel, now, request, seq],
            )
            .map_err(db_error)?;
        if changed != 1 {
            return Err(replayed());
        }
        tx.execute(
            "UPDATE repo_memory_captures SET updated_at=?2,
             state=CASE WHEN EXISTS(SELECT 1 FROM repo_memory_candidates WHERE capture_id=?1 AND resolution IN ('dir','repo'))
                         THEN 'resolved' ELSE 'discarded' END
             WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM repo_memory_candidates WHERE capture_id=?1 AND validation='valid' AND resolution='pending')",
            params![row.capture, now],
        )
        .map_err(db_error)?;
        Ok(receipt)
    })
    .await
}
