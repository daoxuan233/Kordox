use arr_kernel_api::AppError;
use rusqlite::{params, TransactionBehavior};
use serde_json::json;

use super::sha;
use crate::storage::{repo::approval_audit::db_error, Storage};

const WEEK: i64 = 7 * 86_400_000;

// Rule IDs already have a base32 CHECK. Matching the bracketed ID against the
// project's active set also collapses repeated citations in a single source.
const SOURCES: &str = "
WITH active AS MATERIALIZED (
    SELECT i.id,i.project_id,i.rule_id,i.kind,i.file_path,i.created_at
    FROM repo_memory_items i JOIN projects p ON p.id=i.project_id
    WHERE i.state='active' AND p.archived_at IS NULL
), reviews(run,card,src,body,at) AS (
    SELECT run_id,task_card_id,'review_round:'||id,points_json,coalesce(decided_at,created_at)
    FROM review_rounds WHERE coalesce(decided_at,created_at) BETWEEN ?1 AND ?2
    UNION ALL
    SELECT run_id,task_card_id,'decision:'||id,note,coalesce(resolved_at,created_at)
    FROM decisions WHERE note IS NOT NULL AND coalesce(resolved_at,created_at) BETWEEN ?1 AND ?2
), cards AS (
    SELECT v.id,t.run_id,t.id AS card,r.project_id,v.check_id,v.state,v.excerpt,
           coalesce(v.ended_at,v.started_at) AS at
    FROM card_verifications v JOIN task_cards t ON t.id=v.task_card_id
    JOIN orchestration_runs r ON r.id=t.run_id
    WHERE coalesce(v.ended_at,v.started_at) BETWEEN ?1 AND ?2 AND v.excerpt IS NOT NULL
), failures(project_id,run,card,key,body,at) AS (
    SELECT project_id,run_id,card,'card:'||id,excerpt,at
    FROM cards WHERE state='failed' AND check_id<>'memory.ast_grep'
    UNION ALL
    SELECT q.project_id,e.run_id,e.task_card_id,'merge:'||v.id,v.excerpt,coalesce(v.ended_at,v.started_at)
    FROM merge_queue_checks v JOIN merge_queues q ON q.id=v.queue_id
    LEFT JOIN merge_queue_entries e ON e.id=v.entry_id AND e.queue_id=q.id
    WHERE v.state='failed' AND v.excerpt IS NOT NULL AND coalesce(v.ended_at,v.started_at) BETWEEN ?1 AND ?2
), findings AS (
    SELECT *,CASE WHEN json_valid(excerpt) THEN excerpt ELSE '{}' END AS doc
    FROM cards WHERE check_id='memory.ast_grep'
)
SELECT i.id,v.run,v.card,'review_citation',v.src,v.at
FROM reviews v JOIN orchestration_runs r ON r.id=v.run JOIN active i ON i.project_id=r.project_id
WHERE v.at>=i.created_at AND instr(v.body,'['||i.rule_id||']')>0
UNION ALL
SELECT i.id,v.run,v.card,'test_failure',json_array(v.key,i.id),v.at
FROM failures v JOIN active i ON i.project_id=v.project_id AND i.kind='regression_test'
WHERE v.at>=i.created_at AND instr(replace(v.body,char(92),'/'),i.file_path)>0
UNION ALL
SELECT i.id,v.run_id,v.card,'ast_grep_match',
       json_array(v.id,i.rule_id,m.value->>'path',m.value->>'line'),v.at
FROM findings v JOIN json_each(v.doc,'$.matches') m
JOIN active i ON i.project_id=v.project_id AND i.kind='ast_grep_rule'
WHERE v.at>=i.created_at AND v.doc->>'schema'='kordox.ast-grep-matches/1'
  AND json_type(v.doc,'$.matches')='array'
  AND CASE WHEN m.type='object' THEN
      m.value->>'ruleId'=i.rule_id AND json_type(m.value,'$.path')='text'
      AND json_type(m.value,'$.line')='integer' END";

struct Hit {
    item: String,
    run: Option<String>,
    card: Option<String>,
    kind: String,
    src: String,
    at: i64,
}

pub(super) async fn tick(db: &Storage, now: i64) -> Result<(), AppError> {
    // Scan on a reader, not on the shared SQLite writer. A second check under
    // BEGIN IMMEDIATE covers concurrent scans, including another host process.
    let hits = db
        .read(move |c| {
            let mut stmt = c.prepare(SOURCES).map_err(db_error)?;
            let rows = stmt
                .query_map(params![now.saturating_sub(WEEK), now], |r| {
                    Ok(Hit {
                        item: r.get(0)?,
                        run: r.get(1)?,
                        card: r.get(2)?,
                        kind: r.get(3)?,
                        src: r.get(4)?,
                        at: r.get(5)?,
                    })
                })
                .map_err(db_error)?;
            let mut pending = Vec::new();
            let mut seen = c
                .prepare("SELECT EXISTS(SELECT 1 FROM repo_memory_hits WHERE id=?1)")
                .map_err(db_error)?;
            for row in rows {
                let mut hit = row.map_err(db_error)?;
                if json!({"src":hit.src}).to_string().len() > 2048 {
                    hit.src = format!("sha256:{}", sha(&hit.src));
                }
                let id = sha(json!([hit.item, hit.kind, hit.src]).to_string());
                if !seen
                    .query_row([&id], |r| r.get::<_, bool>(0))
                    .map_err(db_error)?
                {
                    pending.push((id, hit));
                }
            }
            Ok(pending)
        })
        .await?;
    if hits.is_empty() {
        return Ok(());
    }
    db.write(move |conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
        for (id,h) in hits {
            let inserted = tx.execute(
                "INSERT INTO repo_memory_hits(id,item_id,run_id,task_card_id,kind,detail_json,created_at)
                 SELECT ?1,i.id,?3,?4,?5,json_object('src',?6),?7 FROM repo_memory_items i
                 WHERE i.id=?2 AND i.state='active'
                   AND (?3 IS NULL OR EXISTS(SELECT 1 FROM orchestration_runs WHERE id=?3 AND project_id=i.project_id))
                   AND NOT EXISTS(SELECT 1 FROM repo_memory_hits WHERE item_id=i.id AND kind=?5 AND detail_json->>'src'=?6)
                 ON CONFLICT(id) DO NOTHING",
                params![id,h.item,h.run,h.card,h.kind,h.src,h.at],
            ).map_err(db_error)?;
            if inserted == 1 {
                tx.execute(
                    "UPDATE repo_memory_items SET hit_count=hit_count+1,
                     last_hit_at=max(coalesce(last_hit_at,?2),?2),retire_suggested_at=NULL WHERE id=?1",
                    params![h.item,h.at],
                ).map_err(db_error)?;
            }
        }
        tx.commit().map_err(db_error)
    }).await
}
