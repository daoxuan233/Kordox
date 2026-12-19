use std::{
    fs::{self, File},
    io::{self, Read, Write},
    ops::Range,
    path::{Path, PathBuf},
};

use arr_kernel_api::{
    memory::{CandidateDraft, CandidatePayload, CompiledBlock, MemoryRules, SoftRule},
    AppError, ErrorCode,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};

use super::{
    candidates::render_item_file, invalid, providers, sha, EngineInner, OrchestratorEngine,
    Services,
};
use crate::{
    clock::now_utc_ms,
    ipc::dto::{
        MemoryBlockState, MemoryBlockView, MemoryItemReq, MemoryItemView, MemoryItemsListReq,
        MemoryItemsPage,
    },
    paths::is_link_or_reparse,
    storage::repo::{
        approval_audit::{self, db_error, encode_tag, AuditEntry},
        memory::{self, ActiveMemoryItem},
    },
    verification::ast_grep::open_regular,
};

const FILES: [&str; 3] = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"];
const BEGIN: &[u8] = b"<!-- kordox:rules:begin v1 sha256=";
const END: &[u8] = b"<!-- kordox:rules:end -->";
const BOM: &[u8] = b"\xef\xbb\xbf";

fn io_error(_: io::Error) -> AppError {
    invalid("Cannot access project memory file")
}

fn canonical(path: &Path) -> Result<PathBuf, AppError> {
    let actual = dunce::canonicalize(path).map_err(io_error)?;
    let expected = dunce::simplified(path);
    if actual != expected
        && !(cfg!(windows)
            && actual
                .as_os_str()
                .eq_ignore_ascii_case(expected.as_os_str()))
    {
        return Err(invalid("Non-canonical memory path"));
    }
    Ok(actual)
}

fn root(path: &Path) -> Result<PathBuf, AppError> {
    let meta = path.symlink_metadata().map_err(io_error)?;
    if !meta.is_dir() || is_link_or_reparse(&meta) {
        return Err(invalid("Unsafe memory root"));
    }
    canonical(path)
}

// Never create_dir_all through an unchecked ancestor. Canonical equality also
// rejects short-name aliases, even when both names would be under the root.
pub(super) fn target(base: &Path, rel: &str, create_dirs: bool) -> Result<PathBuf, AppError> {
    if rel.contains("..")
        || rel.contains(['\\', ':', '\0'])
        || rel.split('/').any(|s| {
            s.is_empty()
                || s.ends_with([' ', '.'])
                || s.eq_ignore_ascii_case(".git")
                || s.to_ascii_lowercase().starts_with("git~")
        })
    {
        return Err(invalid("Invalid memory path"));
    }
    let mut path = root(base)?;
    let mut parts = rel.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        let parent = parts.peek().is_some();
        let meta = match path.symlink_metadata() {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if !parent || !create_dirs {
                    return Ok(base.join(rel));
                }
                fs::create_dir(&path).map_err(io_error)?;
                path.symlink_metadata().map_err(io_error)?
            }
            Err(e) => return Err(io_error(e)),
        };
        if is_link_or_reparse(&meta) || (parent && !meta.is_dir()) || (!parent && !meta.is_file()) {
            return Err(invalid("Unsafe memory target"));
        }
        canonical(&path)?;
    }
    Ok(path)
}

pub(super) fn read(path: &Path) -> Result<Option<Vec<u8>>, AppError> {
    let mut file = match open_regular(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(io_error(e)),
    };
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(io_error)?;
    Ok(Some(bytes))
}

fn read_utf8(path: &Path) -> Result<Option<String>, AppError> {
    read(path)?
        .map(String::from_utf8)
        .transpose()
        .map_err(|_| invalid("Memory file is not UTF-8"))
}

pub(super) fn validate_target(
    item: &ActiveMemoryItem,
    rules: &dyn MemoryRules,
) -> Result<(), AppError> {
    let path = match item.kind.as_str() {
        "soft_rule" => format!(".kordox/rules/{}.md", item.rule_id),
        "ast_grep_rule" => format!(".kordox/memory/ast-grep/{}.yml", item.rule_id),
        "regression_test" => {
            let payload: CandidatePayload = serde_json::from_value(json!({
                "kind":item.kind,
                "payload":serde_json::from_str::<Value>(item.payload_json.as_deref().unwrap_or("")).map_err(|_| invalid("Missing test payload"))?
            })).map_err(|_| invalid("Invalid test payload"))?;
            let draft = CandidateDraft {
                title: item.rule_id.clone(),
                rationale: item.rule_id.clone(),
                path_prefix: item.scope_prefix.clone(),
                payload,
            };
            rules
                .validate_static(&draft)
                .map_err(|_| invalid("Invalid regression test"))?;
            let CandidatePayload::RegressionTest { path, .. } = draft.payload else {
                return Err(invalid("Invalid test path"));
            };
            path
        }
        _ => return Err(invalid("Invalid memory kind")),
    };
    if path != item.file_path {
        return Err(invalid("Unexpected memory target"));
    }
    Ok(())
}

fn compile(
    c: &Connection,
    project: &str,
    base: &Path,
    rules: &dyn MemoryRules,
) -> Result<CompiledBlock, AppError> {
    let mut soft = Vec::new();
    for item in memory::active_items(c, project, "soft_rule").map_err(db_error)? {
        if item.sync_state != "synced" {
            continue;
        }
        let markdown = if let Some(payload) = &item.payload_json {
            serde_json::from_str::<Value>(payload)
                .ok()
                .and_then(|v| v["markdown"].as_str().map(str::to_owned))
        } else {
            // Purging a run sets candidate_id to NULL. Only trust the surviving
            // rule file if its bytes still match the originally confirmed item.
            let text = validate_target(&item, rules)
                .and_then(|()| target(base, &item.file_path, false))
                .and_then(|path| read_utf8(&path));
            let text = match text {
                Ok(text) => text,
                Err(e) => {
                    tracing::warn!(rule_id = %item.rule_id, reason = %e.message, "Skipping purged memory rule");
                    continue;
                }
            };
            text.filter(|text| sha(text) == item.content_sha256)
                .and_then(|text| text.split_once("\n---\n").map(|(_, body)| body.to_owned()))
        };
        if let Some(markdown) = markdown {
            soft.push(SoftRule {
                rule_id: item.rule_id,
                scope: item.scope_prefix,
                markdown,
                hit_count: item.hit_count,
                last_hit_at: item.last_hit_at,
            });
        }
    }
    Ok(rules.compile(&soft))
}

// The range excludes the newline after the footer, so an existing suffix
// (including an absent final newline) is never reconstructed.
fn managed(bytes: &[u8]) -> Result<Option<Range<usize>>, ()> {
    let mut start = None;
    let mut range = None;
    let mut pos = if bytes.starts_with(BOM) { BOM.len() } else { 0 };
    for raw in bytes[pos..].split_inclusive(|b| *b == b'\n') {
        let line = raw.trim_ascii_end();
        if line.starts_with(b"<!-- kordox:rules:begin") {
            if start.is_some() || range.is_some() {
                return Err(());
            }
            let digest = line
                .strip_prefix(BEGIN)
                .and_then(|s| s.strip_suffix(b" -->"))
                .ok_or(())?;
            start = Some((pos, pos + raw.len(), digest));
        } else if line.starts_with(b"<!-- kordox:rules:end") {
            let (from, body, digest) = start.take().ok_or(())?;
            if line != END || sha(&bytes[body..pos]).as_bytes() != digest {
                return Err(());
            }
            range = Some(from..pos + END.len());
        }
        pos += raw.len();
    }
    if start.is_some() {
        return Err(());
    }
    Ok(range)
}

fn merge(bytes: &[u8], range: Option<Range<usize>>, block: &CompiledBlock) -> Vec<u8> {
    let sample = range.as_ref().map_or(bytes, |r| &bytes[r.clone()]);
    let crlf = sample
        .iter()
        .position(|b| *b == b'\n')
        .is_some_and(|i| i > 0 && sample[i - 1] == b'\r');
    let eol = if crlf { "\r\n" } else { "\n" };
    let mut text = block.text.replace("\r\n", "\n").replace('\n', eol);
    if let Some((_, rest)) = text.split_once('\n') {
        if let Some(body) = rest.strip_suffix(&format!("<!-- kordox:rules:end -->{eol}")) {
            text = text.replacen(&block.body_sha256, &sha(body), 1);
        }
    }
    if let Some(r) = range {
        [
            &bytes[..r.start],
            text.trim_end_matches(eol).as_bytes(),
            &bytes[r.end..],
        ]
        .concat()
    } else {
        let separator = if bytes.is_empty() || bytes == BOM || bytes.ends_with(b"\n") {
            ""
        } else {
            eol
        };
        [bytes, separator.as_bytes(), text.as_bytes()].concat()
    }
}

fn document(base: &Path, name: &str, block: &CompiledBlock, write: bool) -> MemoryBlockState {
    try_document(base, name, block, write).unwrap_or_else(|e| {
        tracing::warn!(file = name, reason = %e.message, "Skipping managed memory document");
        MemoryBlockState::ManuallyEdited
    })
}

fn try_document(
    base: &Path,
    name: &str,
    block: &CompiledBlock,
    write: bool,
) -> Result<MemoryBlockState, AppError> {
    let path = target(base, name, false)?;
    let before = read_utf8(&path)?;
    // A rename can replace a read-only file on Unix. Refuse it on every platform.
    if before.is_some()
        && path
            .symlink_metadata()
            .map_err(io_error)?
            .permissions()
            .readonly()
    {
        return Err(invalid("Read-only memory document"));
    }
    let bytes = before.as_deref().unwrap_or_default().as_bytes();
    let Ok(range) = managed(bytes) else {
        return Ok(MemoryBlockState::ManuallyEdited);
    };
    if write {
        let next = merge(bytes, range, block);
        if bytes != next {
            // Stage only in the managed namespace. Recheck under the project
            // lease and replace by rename, never truncate a hard-linked file.
            let staging = target(base, ".kordox/rules/.stage", true)?;
            let mut temp = tempfile::NamedTempFile::new_in(
                staging
                    .parent()
                    .ok_or_else(|| invalid("Missing rules directory"))?,
            )
            .map_err(io_error)?;
            temp.write_all(&next).map_err(io_error)?;
            if before.is_some() {
                temp.as_file()
                    .set_permissions(
                        open_regular(&path)
                            .map_err(io_error)?
                            .metadata()
                            .map_err(io_error)?
                            .permissions(),
                    )
                    .map_err(io_error)?;
                if read_utf8(&target(base, name, false)?)? != before {
                    return Ok(MemoryBlockState::ManuallyEdited);
                }
                temp.persist(&path).map_err(|e| io_error(e.error))?;
            } else {
                temp.persist_noclobber(&path)
                    .map_err(|e| io_error(e.error))?;
            }
        }
    }
    Ok(MemoryBlockState::Ok)
}

pub(super) fn rebuild(
    c: &Connection,
    base: &Path,
    project: &str,
    rules: &dyn MemoryRules,
) -> Result<(), AppError> {
    let block = compile(c, project, base, rules)?;
    for file in FILES {
        document(base, file, &block, true);
    }
    Ok(())
}

pub(super) fn audit(
    tx: &Transaction<'_>,
    item: &ActiveMemoryItem,
    action: &str,
    detail: Value,
) -> Result<(), AppError> {
    approval_audit::append(
        tx,
        &AuditEntry {
            action: action.into(),
            target_id: item.id.clone(),
            tier: "t1".into(),
            actor_kind: "user".into(),
            channel: "desktop".into(),
            actor_device_id: None,
            request_id: None,
            webauthn_used: false,
            outcome: "succeeded".into(),
            detail,
            occurred_at: now_utc_ms(),
        },
    )?;
    Ok(())
}

pub(super) async fn with_item<T: Send + 'static>(
    engine: &EngineInner,
    services: Services,
    id: String,
    apply: impl FnOnce(&Transaction<'_>, &Path, &ActiveMemoryItem, &dyn MemoryRules) -> Result<T, AppError>
        + Send
        + 'static,
) -> Result<T, AppError> {
    let locks = engine.options().write_locks;
    engine
        .db
        .write(move |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let (project, kind, path): (String, String, String) = tx
                .query_row(
                    "SELECT i.project_id,i.kind,p.root_path FROM repo_memory_items i
             JOIN projects p ON p.id=i.project_id AND p.archived_at IS NULL
             WHERE i.id=?1 AND i.state='active'",
                    [&id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(db_error)?
                .ok_or_else(|| invalid("Unknown or retired memory item"))?;
            let _lease = locks.acquire(&project, &id)?;
            let item = memory::active_items(&tx, &project, &kind)
                .map_err(db_error)?
                .into_iter()
                .find(|i| i.id == id)
                .ok_or_else(|| invalid("Missing memory item"))?;
            let result = apply(&tx, Path::new(&path), &item, services.rules.as_ref())?;
            tx.commit().map_err(db_error)?;
            Ok(result)
        })
        .await
}

fn sync_item(
    tx: &Transaction<'_>,
    base: &Path,
    item: &ActiveMemoryItem,
    rules: &dyn MemoryRules,
) -> Result<MemoryItemView, AppError> {
    validate_target(item, rules)?;
    let path = target(base, &item.file_path, true)?;
    let test = item.kind == "regression_test";
    if read(&path)?.is_none() {
        let bytes = render_item_file(item)?;
        if sha(&bytes) != item.content_sha256 {
            return Err(invalid("Memory item digest mismatch"));
        }
        if test {
            audit(
                tx,
                item,
                "memory.item.sync",
                json!({"projectId":item.project_id,"filePath":item.file_path}),
            )?;
        }
        File::create_new(&path)
            .and_then(|mut f| f.write_all(&bytes))
            .map_err(io_error)?;
    }
    let synced = read(&target(base, &item.file_path, false)?)?
        .is_some_and(|b| sha(b) == item.content_sha256);
    let state = if synced { "synced" } else { "conflict" };
    if state != item.sync_state {
        tx.execute(
            "UPDATE repo_memory_items SET sync_state=?2,synced_at=?3 WHERE id=?1",
            params![item.id, state, synced.then(now_utc_ms)],
        )
        .map_err(db_error)?;
    }
    if item.kind == "soft_rule" {
        rebuild(tx, base, &item.project_id, rules)?;
    }
    memory::item_view(tx, &item.id)
}

pub(super) async fn tick(engine: &EngineInner, services: &Services) -> Result<(), AppError> {
    let ids = engine
        .db
        .read(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT i.id FROM repo_memory_items i JOIN projects p ON p.id=i.project_id
             WHERE p.archived_at IS NULL AND i.state='active' AND i.sync_state='pending_sync'
             AND i.kind IN ('soft_rule','ast_grep_rule') ORDER BY i.id",
                )
                .map_err(db_error)?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)
        })
        .await?;
    for id in ids {
        if engine.is_shutting_down() {
            break;
        }
        if let Err(e) = with_item(engine, services.clone(), id, |tx, base, item, rules| {
            if item.sync_state == "pending_sync" && item.kind != "regression_test" {
                sync_item(tx, base, item, rules)?;
            }
            Ok(())
        })
        .await
        {
            if e.code != ErrorCode::ProjectWriteLocked {
                tracing::warn!(code=?e.code,"Pending rule sync failed");
            }
        }
    }
    Ok(())
}

impl OrchestratorEngine {
    pub async fn memory_item_sync(&self, req: MemoryItemReq) -> Result<MemoryItemView, AppError> {
        let services =
            providers(&self.services).ok_or_else(|| invalid("Memory module unavailable"))?;
        with_item(&self.services, services, req.item_id, sync_item).await
    }

    pub async fn memory_items_list(
        &self,
        req: MemoryItemsListReq,
    ) -> Result<MemoryItemsPage, AppError> {
        if req.project_id.trim().is_empty()
            || req
                .cursor
                .as_ref()
                .is_some_and(|c| c.is_empty() || c.len() > 128 || c.contains('\0'))
        {
            return Err(invalid("Invalid memory query"));
        }
        let services = providers(&self.services);
        self.services
            .db
            .read(move |conn| {
                let state = req.state.map(encode_tag).transpose()?;
                let (items, next_cursor) = memory::items_page(
                    conn,
                    &req.project_id,
                    state.as_deref(),
                    req.cursor.as_deref(),
                )?;
                let root = conn
                    .query_row(
                        "SELECT root_path FROM projects WHERE id=?1 AND archived_at IS NULL",
                        [&req.project_id],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .map_err(db_error)?;
                let mut blocks = Vec::new();
                if let Some(path) = root {
                    let base = Path::new(&path);
                    let compiled = services
                        .map(|s| compile(conn, &req.project_id, base, s.rules.as_ref()))
                        .transpose()?;
                    for file in FILES {
                        let (state, evicted) = match &compiled {
                            Some(block) => (
                                document(base, file, block, false),
                                block.omitted_rule_ids.clone(),
                            ),
                            None => (MemoryBlockState::RulesUnavailable, vec![]),
                        };
                        blocks.push(MemoryBlockView {
                            file: file.into(),
                            state,
                            evicted,
                        });
                    }
                }
                Ok(MemoryItemsPage {
                    items,
                    blocks,
                    next_cursor,
                })
            })
            .await
    }
}
