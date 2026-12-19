use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::{
    approval_audit::{append, db_error, AuditEntry},
    encode_json, not_found, read_json,
};
use crate::{
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{
        RaceScheduleFireView, RaceScheduleFiresReq, RaceScheduleFiresRes, RaceScheduleUpsertReq,
        RaceScheduleView,
    },
    orchestrator::race::{
        invalid,
        schedule::{self, Window},
        RaceSchedulePins,
    },
    storage::Storage,
};

#[derive(Debug, PartialEq, Eq)]
pub struct ScheduleFire {
    pub state: String,
    pub run_id: Option<String>,
    pub fired_at: Option<i64>,
}

pub(crate) struct RaceRun {
    pub id: String,
    pub project: String,
    pub target: Option<String>,
    pub head: Option<String>,
    pub protocol: crate::ipc::dto::AdversarialSpec,
    pub terminal: bool,
    pub stopped: bool,
}

pub(crate) fn unscored(c: &Connection) -> Result<Vec<RaceRun>, AppError> {
    let mut stmt=c.prepare(
        "SELECT r.id,r.project_id,json_extract(origin_json,'$.race.target'),
            json_extract(origin_json,'$.race.targetHead'),json_extract(origin_json,'$.race.adversarial'),
            state IN ('completed','failed','cancelled'),
            state='cancelled' AND coalesce(error_message,'')<>?1
         FROM orchestration_runs r
         WHERE r.event_authority<>'none' AND json_type(pins_json,'$.raceWorktrees')='object'
           AND NOT EXISTS(SELECT 1 FROM run_events e WHERE e.run_id=r.id AND e.kind='race.scored')
         ORDER BY r.created_at,r.id"
    ).map_err(db_error)?;
    let rows = stmt
        .query_map([schedule::ENDED], |r| {
            Ok(RaceRun {
                id: r.get(0)?,
                project: r.get(1)?,
                target: r.get(2)?,
                head: r.get(3)?,
                protocol: super::read_optional_json(r, 4)?.unwrap_or_default(),
                terminal: r.get(5)?,
                stopped: r.get(6)?,
            })
        })
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

#[derive(Clone, Debug)]
pub(crate) struct RaceEntry {
    pub id: String,
    pub seat_id: String,
    pub node_id: String,
    pub provider: String,
    pub model_family: String,
    pub effort: Option<String>,
    pub task_card_id: String,
    pub card_worktree_id: String,
    pub harvest_sha: String,
    pub base_sha: String,
    pub frozen_tests_sha256: Option<String>,
    pub frozen_tests_count: Option<u32>,
    pub gate_state: String,
    pub diff_lines: i64,
    pub cost_tokens: Option<i64>,
    pub duration_ms: Option<i64>,
    pub risks: i64,
    pub harvested_at: i64,
    pub score_permille: Option<u32>,
    pub valid_opponent_tests: u32,
    pub rank: Option<u32>,
    pub paths: Vec<String>,
}

// A terminal DAG may already have retired its physical checkout. A harvest
// is identified by the commit and attempt, not the current checkout state.
pub(crate) fn harvests(
    c: &Connection,
    run: &str,
    config: Option<&crate::aliases::model::AliasConfig>,
) -> Result<Vec<RaceEntry>, AppError> {
    let mut stmt=c.prepare(
        "SELECT x.id,c.title,coalesce(json_extract(s.output_json,'$.workflowNodeId'),
            (SELECT key FROM json_each(r.pins_json,'$.raceWorktrees') WHERE value=w.id)),
            e.provider,e.cli_model,e.model_alias,e.effort,c.id,w.id,w.harvest_sha,w.base_sha,
            CASE c.verify_state WHEN 'passed' THEN 'passed' WHEN 'failed' THEN 'failed'
                WHEN 'advisory_failed' THEN 'failed' ELSE 'not_run' END,
            (SELECT sum(coalesce(u.tokens_in,0)+coalesce(u.tokens_out,0))
             FROM orchestration_steps t JOIN span_usage u ON u.span_id=t.span_id
             WHERE t.task_card_id=c.id AND (u.tokens_in IS NOT NULL OR u.tokens_out IS NOT NULL)),
            max(0,e.ended_at-e.started_at),
            (SELECT count(*) FROM harvest_findings f WHERE f.card_worktree_id=w.id
              AND class='risk' AND resolution='open'),
            coalesce((SELECT min(h.created_at) FROM run_events h WHERE h.run_id=r.id
               AND h.kind='harvest.recorded' AND json_extract(h.payload_json,'$.harvestSha')=w.harvest_sha
               AND coalesce(json_extract(h.payload_json,'$.card'),json_extract(h.payload_json,'$.taskCardId'))=c.id),
               s.ended_at,w.updated_at),
            x.frozen_tests_sha256,x.frozen_tests_count,x.diff_lines
         FROM orchestration_runs r JOIN task_cards c ON c.run_id=r.id
         JOIN card_worktrees w ON w.run_id=r.id AND w.task_card_id=c.id AND c.attempts=w.attempt
         JOIN orchestration_steps s ON s.id=(SELECT t.id FROM orchestration_steps t
            WHERE t.run_id=r.id AND t.task_card_id=c.id AND t.attempt=w.attempt
              AND t.kind='execution' AND t.span_id IS NOT NULL ORDER BY t.seq DESC LIMIT 1)
         JOIN execution_spans e ON e.id=s.span_id
         LEFT JOIN race_entries x ON x.run_id=r.id AND x.seat_id=c.title AND x.harvest_sha=w.harvest_sha
         WHERE r.id=?1 AND w.harvest_sha IS NOT NULL AND w.state IN ('harvested','merged_to_run','discarded')
         ORDER BY c.card_key"
    ).map_err(db_error)?;
    let rows = stmt
        .query_map([run], |r| {
            let model: String = r.get(4)?;
            let alias: String = r.get(5)?;
            let family = config
                .and_then(|cfg| cfg.model_family(&alias, (!model.is_empty()).then_some(&model)))
                .map(|key| key.model_family)
                .unwrap_or_else(|| if model.is_empty() { alias } else { model });
            Ok(RaceEntry {
                id: r.get::<_, Option<String>>(0)?.unwrap_or_else(new_id),
                seat_id: r.get(1)?,
                node_id: r.get(2)?,
                provider: r.get(3)?,
                model_family: family,
                effort: r.get(6)?,
                task_card_id: r.get(7)?,
                card_worktree_id: r.get(8)?,
                harvest_sha: r.get(9)?,
                base_sha: r.get(10)?,
                gate_state: r.get(11)?,
                cost_tokens: r.get(12)?,
                duration_ms: r.get(13)?,
                risks: r.get(14)?,
                harvested_at: r.get(15)?,
                frozen_tests_sha256: r.get(16)?,
                frozen_tests_count: r.get(17)?,
                diff_lines: r.get::<_, Option<i64>>(18)?.unwrap_or_default(),
                score_permille: None,
                valid_opponent_tests: 0,
                rank: None,
                paths: vec![],
            })
        })
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

pub(crate) fn save_harvest(
    tx: &Transaction<'_>,
    run: &str,
    e: &mut RaceEntry,
    now: i64,
) -> Result<(), AppError> {
    e.id=tx.query_row(
        "INSERT INTO race_entries(id,run_id,seat_id,node_id,provider,model_family,effort,task_card_id,
            card_worktree_id,harvest_sha,frozen_tests_sha256,frozen_tests_count,gate_state,
            diff_lines,cost_tokens,duration_ms,created_at,updated_at)
         SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?17
         WHERE EXISTS(SELECT 1 FROM card_worktrees w JOIN task_cards c ON c.id=w.task_card_id
             WHERE w.id=?9 AND w.run_id=?2 AND w.harvest_sha=?10 AND w.attempt=c.attempts)
         ON CONFLICT(run_id,seat_id) DO UPDATE SET
           provider=excluded.provider,model_family=excluded.model_family,effort=excluded.effort,
           card_worktree_id=excluded.card_worktree_id,task_card_id=excluded.task_card_id,
           harvest_sha=excluded.harvest_sha,frozen_tests_sha256=excluded.frozen_tests_sha256,
           frozen_tests_count=excluded.frozen_tests_count,gate_state=excluded.gate_state,
           diff_lines=excluded.diff_lines,cost_tokens=excluded.cost_tokens,duration_ms=excluded.duration_ms,
           updated_at=excluded.updated_at
         WHERE race_entries.valid_opponent_tests IS NULL RETURNING id",
        params![e.id,run,e.seat_id,e.node_id,e.provider,e.model_family,e.effort,e.task_card_id,
            e.card_worktree_id,e.harvest_sha,e.frozen_tests_sha256,e.frozen_tests_count,e.gate_state,
            e.diff_lines,e.cost_tokens,e.duration_ms,now],|r|r.get(0)
    ).map_err(db_error)?;
    Ok(())
}

pub(crate) fn save_score(
    tx: &Transaction<'_>,
    run: &str,
    project: &str,
    e: &RaceEntry,
    now: i64,
) -> Result<(), AppError> {
    super::require_changed(tx.execute(
        "UPDATE race_entries SET score_permille=?3,valid_opponent_tests=?4,rank=?5,updated_at=?6
         WHERE id=?1 AND run_id=?2 AND harvest_sha=?7 AND gate_state=?8 AND valid_opponent_tests IS NULL
           AND EXISTS(SELECT 1 FROM orchestration_runs WHERE id=?2 AND project_id=?9
             AND state IN ('completed','cancelled','failed'))",
        params![e.id,run,e.score_permille,e.valid_opponent_tests,e.rank,now,e.harvest_sha,e.gate_state,project]
    ).map_err(db_error)?,"Race score")
}

pub(crate) fn winner_request(
    tx: &Transaction<'_>,
    run: &str,
    id: &str,
    path: &str,
) -> Result<Option<crate::orchestrator::merge_queue::model::EnqueueRequest>, AppError> {
    use crate::orchestrator::merge_queue::model::{EnqueueRequest, EntrySource, QueueTarget};
    tx.query_row(
        "SELECT r.project_id,json_extract(r.origin_json,'$.race.target'),w.task_card_id,w.attempt,w.id,w.base_sha,w.harvest_sha
         FROM race_entries x JOIN orchestration_runs r ON x.run_id=r.id
         JOIN card_worktrees w ON w.id=x.card_worktree_id AND w.run_id=r.id
            AND w.task_card_id=x.task_card_id AND w.harvest_sha=x.harvest_sha
         JOIN task_cards c ON c.id=w.task_card_id AND c.attempts=w.attempt
         WHERE r.id=?1 AND x.id=?2 AND x.queue_entry_id IS NULL AND x.valid_opponent_tests IS NOT NULL
           AND NOT EXISTS(SELECT 1 FROM race_entries a WHERE a.run_id=r.id AND a.queue_entry_id IS NOT NULL)",
        params![run,id],|r|Ok(EnqueueRequest{
            queue_target:QueueTarget{project_id:r.get(0)?,worktree_id:r.get::<_,Option<String>>(1)?.filter(|id|id!="root"),path:path.into()},
            run_id:run.into(),task_card_id:r.get(2)?,attempt:r.get(3)?,card_worktree_id:r.get(4)?,
            base_sha:r.get(5)?,harvest_sha:r.get(6)?,source:EntrySource::RaceWinner,supersedes_entry_id:None,
        })
    ).optional().map_err(db_error)
}

pub(crate) fn link_queue(
    tx: &Transaction<'_>,
    run: &str,
    id: &str,
    now: i64,
) -> Result<(), AppError> {
    let count = tx
        .execute(
            "UPDATE race_entries AS x SET updated_at=?3,queue_entry_id=e.id
         FROM merge_queue_entries e JOIN merge_queues q ON q.id=e.queue_id
         WHERE x.run_id=?1 AND x.id=?2 AND x.queue_entry_id IS NULL
           AND e.run_id=x.run_id AND e.card_worktree_id=x.card_worktree_id
           AND e.harvest_sha=x.harvest_sha AND e.source='race_winner' AND q.state<>'closed'",
            params![run, id, now],
        )
        .map_err(db_error)?;
    super::require_changed(count, "Race winner queue entry")
}

pub(crate) struct Followup {
    pub run: String,
    pub project: String,
    pub target: Option<String>,
    pub winner: Option<String>,
    pub retry: bool,
    pub cleanup: bool,
}

pub(crate) fn followups(c: &Connection, now: i64) -> Result<Vec<Followup>, AppError> {
    let mut stmt=c.prepare(
        "WITH scored AS (
            SELECT e.run_id,r.project_id,json_extract(r.origin_json,'$.race.target') AS target,
                coalesce(json_extract(e.payload_json,'$.winnerEntryId'),
                    (SELECT json_extract(d.choice_json,'$.entryId') FROM decisions d WHERE d.run_id=e.run_id
                    AND d.kind='race_inconclusive' AND d.state='resolved' AND d.choice='pick_winner')) AS winner,
                e.created_at AS scored_at
            FROM run_events e JOIN orchestration_runs r ON r.id=e.run_id WHERE e.kind='race.scored')
         SELECT s.run_id,s.project_id,s.target,s.winner,
             x.id IS NOT NULL AND x.queue_entry_id IS NULL AS retry,
             (s.scored_at<=?1 OR q.state IS 'applied') AND EXISTS(
                 SELECT 1 FROM race_entries y JOIN card_worktrees w ON y.card_worktree_id=w.id
                 WHERE y.run_id=s.run_id AND y.id IS NOT s.winner AND w.discarded_at IS NULL
                 AND w.state='harvested') AS cleanup
         FROM scored s LEFT JOIN race_entries x ON s.winner=x.id AND x.run_id=s.run_id
            LEFT JOIN merge_queue_entries q ON q.id=x.queue_entry_id
         WHERE retry OR cleanup"
    ).map_err(db_error)?;
    let rows = stmt
        .query_map([now.saturating_sub(7 * 86_400_000)], |r| {
            Ok(Followup {
                run: r.get(0)?,
                project: r.get(1)?,
                target: r.get(2)?,
                winner: r.get(3)?,
                retry: r.get(4)?,
                cleanup: r.get(5)?,
            })
        })
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

/// Read the persisted score, without reinterpreting a later card or model configuration.
#[derive(Debug)]
pub struct Entry {
    pub id: String,
    pub seat_id: String,
    pub provider: String,
    pub model_family: String,
    pub effort: Option<String>,
    pub card_worktree_id: Option<String>,
    pub frozen_tests_sha256: Option<String>,
    pub frozen_tests_count: Option<u32>,
    pub gate_state: String,
    pub score_permille: Option<u32>,
    pub valid_opponent_tests: Option<u32>,
    pub rank: Option<u32>,
    pub diff_lines: Option<i64>,
    pub cost_tokens: Option<i64>,
    pub duration_ms: Option<i64>,
    pub queue_entry_id: Option<String>,
}

pub fn entries(c: &Connection, run: &str) -> rusqlite::Result<Vec<Entry>> {
    let mut stmt = c.prepare(
        "SELECT id,seat_id,provider,model_family,effort,card_worktree_id,frozen_tests_sha256,
            frozen_tests_count,gate_state,score_permille,valid_opponent_tests,rank,diff_lines,
            cost_tokens,duration_ms,queue_entry_id
         FROM race_entries WHERE run_id=?1 ORDER BY rank NULLS LAST,seat_id",
    )?;
    let rows = stmt.query_map([run], |r| {
        Ok(Entry {
            id: r.get(0)?,
            seat_id: r.get(1)?,
            provider: r.get(2)?,
            model_family: r.get(3)?,
            effort: r.get(4)?,
            card_worktree_id: r.get(5)?,
            frozen_tests_sha256: r.get(6)?,
            frozen_tests_count: r.get(7)?,
            gate_state: r.get(8)?,
            score_permille: r.get(9)?,
            valid_opponent_tests: r.get(10)?,
            rank: r.get(11)?,
            diff_lines: r.get(12)?,
            cost_tokens: r.get(13)?,
            duration_ms: r.get(14)?,
            queue_entry_id: r.get(15)?,
        })
    })?;
    rows.collect()
}

pub fn schedule_fire(
    conn: &Connection,
    schedule_id: &str,
    window_key: &str,
) -> rusqlite::Result<Option<ScheduleFire>> {
    conn.query_row(
        "SELECT state, run_id, fired_at FROM race_schedule_fires
         WHERE schedule_id = ?1 AND window_key = ?2",
        params![schedule_id, window_key],
        |row| {
            Ok(ScheduleFire {
                state: row.get(0)?,
                run_id: row.get(1)?,
                fired_at: row.get(2)?,
            })
        },
    )
    .optional()
}

const COLUMNS:&str="id,project_id,spec_json,days_mask,window_start_min,window_end_min,time_zone,
    refresh_json,budget_v2_json,schedule_digest,consented_digest,consent_audit_seq,state,next_fire_at,created_at,updated_at";

fn decode(row: &Row<'_>) -> rusqlite::Result<RaceScheduleView> {
    Ok(RaceScheduleView {
        id: row.get(0)?,
        project_id: row.get(1)?,
        spec: read_json(row, 2)?,
        days_mask: row.get(3)?,
        window_start_min: row.get(4)?,
        window_end_min: row.get(5)?,
        time_zone: row.get(6)?,
        refresh: read_json(row, 7)?,
        budget: read_json(row, 8)?,
        schedule_digest: row.get(9)?,
        consented_digest: row.get(10)?,
        consent_audit_seq: row.get(11)?,
        state: row.get(12)?,
        next_fire_at: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
        keep_awake: "unavailable".into(),
    })
}

fn conflict() -> AppError {
    AppError::new(
        ErrorCode::RunStateStale,
        "Race schedule state or scheduleDigest changed",
    )
}

pub(crate) fn get(c: &Connection, id: &str) -> Result<RaceScheduleView, AppError> {
    c.query_row(
        &format!("SELECT {COLUMNS} FROM race_schedules WHERE id=?1"),
        [id],
        decode,
    )
    .optional()
    .map_err(db_error)?
    .ok_or_else(|| not_found("Race schedule"))
}

pub(crate) fn list(
    c: &Connection,
    project: Option<&str>,
) -> Result<Vec<RaceScheduleView>, AppError> {
    let mut stmt = c
        .prepare(&format!(
            "SELECT {COLUMNS} FROM race_schedules
        WHERE project_id=?1 OR (?1 IS NULL AND state='active') ORDER BY created_at,id"
        ))
        .map_err(db_error)?;
    let rows = stmt.query_map([project], decode).map_err(db_error)?;
    rows.collect::<Result<_, _>>().map_err(db_error)
}

pub(crate) async fn write<T: Send + 'static>(
    db: &Storage,
    f: impl FnOnce(&Transaction<'_>) -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    db.write(move |c| {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let value = f(&tx)?;
        tx.commit().map_err(db_error)?;
        Ok(value)
    })
    .await
}

fn digest(req: &RaceScheduleUpsertReq) -> Result<String, AppError> {
    let v = json!({"spec":req.spec,"window":{"daysMask":req.days_mask,"startMin":req.window_start_min,
        "endMin":req.window_end_min,"timeZone":req.time_zone},"refresh":req.refresh,
        "budget":req.budget,"seats":req.spec.seats});
    let canonical = arr_types::jcs::canonical_json(&v).map_err(|_| invalid("spec"))?;
    Ok(hex::encode(Sha256::digest(canonical)))
}

pub(crate) fn upsert(
    tx: &Transaction<'_>,
    req: RaceScheduleUpsertReq,
    now: i64,
) -> Result<RaceScheduleView, AppError> {
    req.spec.validate()?;
    req.budget.check("budget")?;
    if req.project_id != req.spec.project_id {
        return Err(invalid("spec.projectId"));
    }
    if !(1..=127).contains(&req.days_mask) {
        return Err(invalid("daysMask"));
    }
    if req.window_start_min >= 1440 {
        return Err(invalid("windowStartMin"));
    }
    if req.window_end_min >= 1440 || req.window_start_min == req.window_end_min {
        return Err(invalid("windowEndMin"));
    }
    if req.time_zone.len() > 64 || jiff::tz::TimeZone::get(&req.time_zone).is_err() {
        return Err(invalid("timeZone"));
    }
    if req
        .refresh
        .iter()
        .any(|r| r.minute >= 1440 || r.provider.trim().is_empty())
    {
        return Err(invalid("refresh"));
    }
    let spec = encode_json(&req.spec)?;
    let refresh = encode_json(&req.refresh)?;
    if spec.len() > 65536 {
        return Err(invalid("spec"));
    }
    if refresh.len() > 4096 {
        return Err(invalid("refresh"));
    }
    if !tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1)",
            [&req.project_id],
            |r| r.get::<_, bool>(0),
        )
        .map_err(db_error)?
    {
        return Err(not_found("projectId"));
    }
    if let Some(id) = &req.spec.session_id {
        if !tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND project_id=?2)",
                params![id, req.project_id],
                |r| r.get::<_, bool>(0),
            )
            .map_err(db_error)?
        {
            return Err(invalid("spec.sessionId"));
        }
    }
    let hash = digest(&req)?;
    let id = if let Some(id) = req.id {
        let old = get(tx, &id)?;
        if old.project_id != req.project_id || old.state == "retired" {
            return Err(conflict());
        }
        id
    } else {
        new_id()
    };
    tx.execute("INSERT INTO race_schedules(id,project_id,spec_json,days_mask,window_start_min,window_end_min,
        time_zone,refresh_json,budget_v2_json,schedule_digest,state,created_at,updated_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'draft',?11,?11)
        ON CONFLICT(id) DO UPDATE SET spec_json=excluded.spec_json,days_mask=excluded.days_mask,
        window_start_min=excluded.window_start_min,window_end_min=excluded.window_end_min,time_zone=excluded.time_zone,
        refresh_json=excluded.refresh_json,budget_v2_json=excluded.budget_v2_json,schedule_digest=excluded.schedule_digest,
        state='draft',consented_digest=NULL,consent_audit_seq=NULL,next_fire_at=NULL,updated_at=excluded.updated_at",
        params![id,req.project_id,spec,req.days_mask,req.window_start_min,req.window_end_min,req.time_zone,
        refresh,encode_json(&req.budget)?,hash,now]).map_err(db_error)?;
    get(tx, &id)
}

pub(crate) fn change(
    tx: &Transaction<'_>,
    id: &str,
    state: &str,
    expected: Option<&str>,
    now: i64,
) -> Result<RaceScheduleView, AppError> {
    let s = get(tx, id)?;
    if !matches!(state, "active" | "paused" | "retired") {
        return Err(invalid("state"));
    }
    if s.state == "retired" {
        return Err(conflict());
    }
    let (hash, seq) = if let Some(expected) = expected {
        if expected != s.schedule_digest {
            return Err(AppError::new(
                ErrorCode::ConfirmDigestMismatch,
                "expectedDigest does not match scheduleDigest",
            ));
        }
        let seq = append(
            tx,
            &AuditEntry {
                action: "race.schedule.consent".into(),
                target_id: id.into(),
                tier: "t2".into(),
                actor_kind: "user".into(),
                channel: "desktop".into(),
                actor_device_id: None,
                webauthn_used: false,
                request_id: None,
                outcome: "succeeded".into(),
                occurred_at: now,
                detail: json!({"scheduleId":id,"scheduleDigest":expected}),
            },
        )?;
        (Some(expected), Some(seq))
    } else {
        (s.consented_digest.as_deref(), s.consent_audit_seq)
    };
    let next = if state == "active" {
        if hash != Some(&s.schedule_digest) || seq.is_none() {
            return Err(conflict());
        }
        let last = latest(tx, id)?;
        schedule::windows(&s, now)?
            .into_iter()
            .find(|w| w.end > now && last.as_ref().is_none_or(|k| w.key > *k))
            .map(|w| w.due)
    } else {
        None
    };
    tx.execute("UPDATE race_schedules SET state=?2,consented_digest=?3,consent_audit_seq=?4,next_fire_at=?5,updated_at=?6 WHERE id=?1",
        params![id,state,hash,seq,next,now]).map_err(db_error)?;
    get(tx, id)
}

pub(crate) fn fires(
    c: &Connection,
    req: RaceScheduleFiresReq,
) -> Result<RaceScheduleFiresRes, AppError> {
    if req
        .cursor
        .as_ref()
        .is_some_and(|s| s.len() != 10 || s.parse::<jiff::civil::Date>().is_err())
    {
        return Err(invalid("cursor"));
    }
    get(c, &req.schedule_id)?;
    let mut stmt = c
        .prepare(
            "SELECT schedule_id,window_key,schedule_digest,run_id,state,created_at,fired_at
        FROM race_schedule_fires WHERE schedule_id=?1 AND (?2 IS NULL OR window_key<?2)
        ORDER BY window_key DESC LIMIT 51",
        )
        .map_err(db_error)?;
    let mut items = stmt
        .query_map(params![req.schedule_id, req.cursor], |r| {
            Ok(RaceScheduleFireView {
                schedule_id: r.get(0)?,
                window_key: r.get(1)?,
                schedule_digest: r.get(2)?,
                run_id: r.get(3)?,
                state: r.get(4)?,
                created_at: r.get(5)?,
                fired_at: r.get(6)?,
            })
        })
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)?;
    let next_cursor = if items.len() > 50 {
        items.pop();
        items.last().map(|i| i.window_key.clone())
    } else {
        None
    };
    Ok(RaceScheduleFiresRes { items, next_cursor })
}

pub(crate) fn latest(c: &Connection, id: &str) -> Result<Option<String>, AppError> {
    c.query_row(
        "SELECT max(window_key) FROM race_schedule_fires WHERE schedule_id=?1",
        [id],
        |r| r.get(0),
    )
    .map_err(db_error)
}

pub(crate) fn plan(
    tx: &Transaction<'_>,
    s: &RaceScheduleView,
    windows: Vec<Window>,
    now: i64,
) -> Result<(), AppError> {
    let last = latest(tx, &s.id)?;
    let mut next = None;
    for w in windows {
        if last.as_ref().is_some_and(|k| w.key <= *k) {
            continue;
        }
        if w.due > now {
            next = Some(w.due);
            break;
        }
        let state = if w.end <= now {
            if w.end <= s.updated_at || w.end < now - 7 * 86_400_000 {
                continue;
            }
            "missed"
        } else if now < s.updated_at {
            "missed"
        } else if now >= w.end - schedule::MIN_REMAINING {
            "window_too_short"
        } else {
            "claimed"
        };
        tx.execute("INSERT INTO race_schedule_fires(schedule_id,window_key,schedule_digest,state,created_at)
            SELECT id,?2,schedule_digest,?3,?4 FROM race_schedules WHERE id=?1 AND state='active'
            AND schedule_digest=?5 AND consented_digest=?5 AND consent_audit_seq=?6
            ON CONFLICT(schedule_id,window_key) DO NOTHING",params![s.id,w.key,state,now,s.schedule_digest,s.consent_audit_seq]).map_err(db_error)?;
    }
    if next != s.next_fire_at {
        tx.execute("UPDATE race_schedules SET next_fire_at=?2 WHERE id=?1 AND state='active' AND consent_audit_seq=?3",
            params![s.id,next,s.consent_audit_seq]).map_err(db_error)?;
    }
    Ok(())
}

pub(crate) struct Claim {
    pub id: String,
    pub key: String,
    pub digest: String,
}

impl Claim {
    pub fn request_id(&self) -> String {
        format!("kordox.race_schedule.v1:{}:{}", self.id, self.key)
    }
}

pub(crate) fn claims(c: &Connection) -> Result<Vec<Claim>, AppError> {
    let mut stmt=c.prepare("SELECT schedule_id,window_key,schedule_digest FROM race_schedule_fires WHERE state='claimed' ORDER BY created_at").map_err(db_error)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Claim {
                id: r.get(0)?,
                key: r.get(1)?,
                digest: r.get(2)?,
            })
        })
        .map_err(db_error)?;
    rows.collect::<Result<_, _>>().map_err(db_error)
}

pub(crate) fn check_start(
    tx: &Transaction<'_>,
    p: &RaceSchedulePins,
    project: &str,
    request: &str,
    now: i64,
) -> Result<(), AppError> {
    let s = get(tx, &p.schedule_id)?;
    let key = request
        .strip_prefix(&format!("kordox.race_schedule.v1:{}:", p.schedule_id))
        .ok_or_else(conflict)?;
    if s.state != "active"
        || s.project_id != project
        || s.consent_audit_seq != Some(p.consent_audit_seq)
        || s.consented_digest.as_ref() != Some(&s.schedule_digest)
        || !tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM race_schedule_fires WHERE schedule_id=?1
            AND window_key=?2 AND state='claimed' AND schedule_digest=?3)",
                params![s.id, key, s.schedule_digest],
                |r| r.get::<_, bool>(0),
            )
            .map_err(db_error)?
    {
        return Err(conflict());
    }
    let w = schedule::window_for_key(&s, key)?;
    if w.end != p.window_end_ms || now < w.due || now >= w.end - schedule::MIN_REMAINING {
        return Err(conflict());
    }
    Ok(())
}

/// A committed run wins over a subsequent schedule edit or clock jump.
pub(crate) fn settle(
    tx: &Transaction<'_>,
    claim: &Claim,
    run: &str,
    now: i64,
    fallback: Option<&str>,
) -> Result<bool, AppError> {
    let exists = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM orchestration_runs WHERE id=?1)",
            [run],
            |r| r.get::<_, bool>(0),
        )
        .map_err(db_error)?;
    if exists {
        let changed = tx
            .execute(
                "UPDATE race_schedule_fires SET state='fired',run_id=?3,fired_at=?4
            WHERE schedule_id=?1 AND window_key=?2 AND state='claimed'",
                params![claim.id, claim.key, run, now],
            )
            .map_err(db_error)?;
        let request = claim.request_id();
        if changed!=0 && !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM approval_audit WHERE request_id=?1 AND action='race.schedule.fired')",
            [&request], |r|r.get::<_,bool>(0),
        ).map_err(db_error)? {
            append(tx,&AuditEntry{
                action:"race.schedule.fired".into(),
                target_id:claim.id.clone(),
                tier:"t1".into(),
                actor_kind:"system".into(),
                channel:"system".into(),
                actor_device_id:None,
                webauthn_used:false,
                request_id:Some(request),
                outcome:"succeeded".into(),
                occurred_at:now,
                detail:json!({"scheduleId":claim.id,"scheduleDigest":claim.digest,"windowKey":claim.key,"runId":run})
            })?;
        }
    } else if let Some(state) = fallback {
        tx.execute("UPDATE race_schedule_fires SET state=?3 WHERE schedule_id=?1 AND window_key=?2 AND state='claimed'",
            params![claim.id,claim.key,state]).map_err(db_error)?;
    }
    Ok(exists)
}

pub(crate) struct ActiveRun {
    pub id: String,
    pub turn: String,
    pub state: String,
    pub end: i64,
}

pub(crate) fn running(c: &Connection) -> Result<Vec<ActiveRun>, AppError> {
    let mut stmt=c.prepare(
        "SELECT id,turn_id,state,json_extract(pins_json,'$.raceSchedule.windowEndMs') FROM orchestration_runs
         WHERE ended_at IS NULL AND state NOT IN ('completed','cancelled','failed')
         AND json_type(pins_json,'$.raceSchedule')='object'"
    ).map_err(db_error)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(ActiveRun {
                id: r.get(0)?,
                turn: r.get(1)?,
                state: r.get(2)?,
                end: r.get(3)?,
            })
        })
        .map_err(db_error)?;
    rows.collect::<Result<_, _>>().map_err(db_error)
}
