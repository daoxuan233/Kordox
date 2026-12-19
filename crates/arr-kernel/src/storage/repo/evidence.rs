use arr_types::evidence::Subject;
use rusqlite::{params, Connection, OptionalExtension, Transaction};

/// Immutable index; retrieve the body via `run_event_blobs::get`.
#[derive(Debug, PartialEq, Eq)]
pub struct EvidenceIndex {
    pub id: String,
    pub anchor_run_id: String,
    pub sha256: String,
    pub bytes: u32,
}

pub fn for_batch(conn: &Connection, batch_id: &str) -> rusqlite::Result<Option<EvidenceIndex>> {
    conn.query_row(
        "SELECT id, anchor_run_id, sha256, bytes FROM evidence_bundles WHERE batch_id = ?1",
        [batch_id],
        |row| {
            Ok(EvidenceIndex {
                id: row.get(0)?,
                anchor_run_id: row.get(1)?,
                sha256: row.get(2)?,
                bytes: row.get(3)?,
            })
        },
    )
    .optional()
}

pub(crate) fn pending(conn: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT b.id FROM merge_queue_batches b
         WHERE b.state IN ('ready','applying','applied')
           AND NOT EXISTS (SELECT 1 FROM evidence_bundles x WHERE x.batch_id=b.id)
         ORDER BY b.created_at,b.id",
    )?;
    let rows = stmt.query_map([], |row| row.get(0))?;
    rows.collect()
}

// Recheck eligibility under the writer lock. The last admitted member is not
// necessarily the last integrated one, and seq gaps do not imply membership.
pub(crate) fn batch(
    conn: &Connection,
    batch_id: &str,
) -> rusqlite::Result<Option<(String, Subject)>> {
    conn.query_row(
        "SELECT e.run_id,q.project_id,q.id,b.id,b.base_commit,b.integration_commit,
                b.target_head_before,b.target_state_before
         FROM merge_queue_batches b JOIN merge_queues q ON q.id=b.queue_id
         JOIN merge_queue_entries e ON e.queue_id=b.queue_id AND e.batch_id=b.id AND e.seq=b.last_seq
         WHERE b.id=?1 AND b.state IN ('ready','applying','applied')",
        [batch_id],
        |row| Ok((row.get(0)?, Subject {
            project_id: row.get(1)?,
            queue_id: row.get(2)?,
            batch_id: row.get(3)?,
            base_commit: row.get(4)?,
            integration_commit: row.get(5)?,
            target_head_before: row.get(6)?,
            target_state_before: row.get(7)?,
            cards: Vec::new(),
        })),
    ).optional()
}

pub(crate) fn insert(
    tx: &Transaction<'_>,
    index: &EvidenceIndex,
    batch_id: &str,
    adversarial: bool,
    created_at: i64,
) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO evidence_bundles
         (id,anchor_run_id,batch_id,schema_version,sha256,bytes,mutation_state,adversarial,created_at)
         VALUES (?1,?2,?3,1,?4,?5,'disabled',?6,?7)",
        params![index.id,index.anchor_run_id,batch_id,index.sha256,index.bytes,adversarial,created_at],
    )?;
    Ok(())
}
