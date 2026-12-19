use std::collections::BTreeSet;

use arr_kernel_api::{AppError, KernelEvent};
use rusqlite::{params, Transaction};
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};

use super::{
    checkout::{git_error, oid, Git},
    invalid,
    model::{BatchId, Queue},
};
use crate::{
    approval::confirm::canonical_json,
    clock::now_utc_ms,
    ids::new_id,
    orchestrator::events::Kind,
    storage::{
        repo::merge_queue::{self as repo, Sql},
        Storage,
    },
};

#[derive(Serialize)]
struct File {
    path: String,
    change: &'static str,
    sha256: Option<String>,
}

async fn files(git: &Git, base: &str, tip: &str) -> Result<Vec<File>, AppError> {
    // Raw diff includes mode-only changes. With renames off every record has one path.
    let diff = git
        .run(&[
            "diff-tree",
            "--no-commit-id",
            "--no-renames",
            "--no-abbrev",
            "-r",
            "--raw",
            "-z",
            base,
            tip,
            "--",
        ])
        .await?;
    let mut result = Vec::new();
    let mut fields = std::str::from_utf8(&diff)
        .map_err(|_| git_error())?
        .split_terminator('\0');
    while let Some(header) = fields.next() {
        let mut parts = header.split(' ');
        let (Some(_), Some(mode), Some(_), Some(object), Some(status), None) = (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
        ) else {
            return Err(git_error());
        };
        let path = fields.next().ok_or_else(git_error)?.to_owned();
        let change = match status {
            "A" => "added",
            "M" | "T" => "modified",
            "D" => "deleted",
            _ => return Err(git_error()),
        };
        let object = oid(object.as_bytes(), git.width)?;
        // Like sandbox_outputs, deletion has no after-image. A gitlink stores a commit ID.
        let sha256 = match mode {
            "000000" if status == "D" => None,
            "160000" => Some(hex::encode(Sha256::digest(object.as_bytes()))),
            _ => Some(hex::encode(Sha256::digest(
                git.run(&["cat-file", "blob", object]).await?,
            ))),
        };
        result.push(File {
            path,
            change,
            sha256,
        });
    }
    result.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
    Ok(result)
}

pub(super) fn supersede(tx: &Transaction<'_>, q: &Queue) -> Result<(), AppError> {
    tx.execute(
        "UPDATE merge_queue_batches SET state='superseded' WHERE queue_id=?1 AND state='ready'",
        [&q.id],
    )
    .db()?;
    tx.execute(
        "UPDATE merge_queue_entries SET state='passed',batch_id=NULL,updated_at=?2
                WHERE queue_id=?1 AND state='batched'",
        params![q.id, now_utc_ms()],
    )
    .db()?;
    Ok(())
}

pub(super) async fn form(
    db: &Storage,
    git: &Git,
    q: &mut Queue,
) -> Result<Option<KernelEvent>, AppError> {
    let p = q.window.verified_prefix_len;
    if p == 0 || q.ready == q.verified {
        return Ok(None);
    }
    let tip = q.verified.as_deref().ok_or_else(git_error)?;
    let files = files(git, q.anchor()?, tip).await?;
    if git.target_head().await? != q.base {
        return Err(invalid("Merge target advanced before batching"));
    }
    repo::change(db, q, move |tx, q| insert(tx, q, &files))
        .await
        .map(Some)
}

fn insert(tx: &Transaction<'_>, q: &Queue, files: &[File]) -> Result<KernelEvent, AppError> {
    let p = q.window.verified_prefix_len;
    let entries = &q.chain()[..p];
    // Sequence bounds describe membership, not a range to select from.
    let first = entries.iter().map(|e| e.seq).min().ok_or_else(git_error)?;
    let last = entries.iter().max_by_key(|e| e.seq).ok_or_else(git_error)?;
    let runs: BTreeSet<_> = entries.iter().map(|e| &e.run_id).collect();
    let out_of_scope = entries.iter().any(|e| e.out_of_scope);
    let members: Vec<_> = entries
        .iter()
        .map(|e| {
            json!({
                "entryId": e.id, "taskCardId": e.card, "attempt": e.attempt, "harvestSha": e.harvest
            })
        })
        .collect();
    let digest = hex::encode(Sha256::digest(canonical_json(&json!({
        "queueId":q.id,"baseCommit":q.anchor()?,"integrationCommit":q.verified,
        "entries":members,"files":files
    }))?));
    let batch: BatchId = new_id();
    let now = now_utc_ms();
    supersede(tx, q)?;
    tx.execute(
        "INSERT INTO merge_queue_batches
            (id,queue_id,first_seq,last_seq,base_commit,integration_commit,batch_digest,
             files_json,out_of_scope,state,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,'ready',?10)",
        params![
            batch,
            q.id,
            first,
            last.seq,
            q.anchor()?,
            q.verified,
            digest,
            json!(files).to_string(),
            out_of_scope,
            now
        ],
    )
    .db()?;
    let count = tx
        .execute(
            "UPDATE merge_queue_entries SET state='batched',batch_id=?2,updated_at=?3
            WHERE queue_id=?1 AND state='passed' AND integration_pos<=?4",
            params![q.id, batch, now, p as u32],
        )
        .db()?;
    if count != p {
        return Err(invalid("Invalid batch membership"));
    }
    repo::fact(
        tx,
        &last.run_id,
        Kind::MergeBatchReady,
        &format!("merge.batch_ready:{batch}"),
        json!({"queueId":q.id,"batchId":batch,"batchDigest":digest,"entries":p,"runIds":runs}),
    )?;
    Ok(KernelEvent::MergeBatchReady {
        anchor_run_id: last.run_id.clone(),
        queue_id: q.id.clone(),
        batch_id: batch,
        entries: p as u32,
    })
}
