use std::collections::HashMap;

use rusqlite::{params, Connection, Row};

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{BoardSnapshotReq, OrchestrationRunView, ShapeType, SpanUsageView, StepKind},
    storage::{db::db_error, Storage},
};

use super::{
    decisions::{self, DecisionRecord},
    encode_json,
    orchestration::{self, RunRecord, StepRecord},
    read_count, read_tag,
    spans::{self, SpanRecord},
    tool_events::{self, ToolEventRecord},
};

pub type BoardScope = BoardSnapshotReq;
pub const BOARD_SPAN_EVENT_LIMIT: u32 = 500;

#[derive(Debug, Default)]
pub struct ToolEventRollup {
    pub total: u64,
    pub file: u64,
    pub skill: u64,
    pub mcp: u64,
    pub tool: u64,
    pub approval: u64,
    pub subtask: u64,
}

pub struct BoardGroupRow {
    pub run_id: Option<String>,
    pub session_id: String,
    pub project_id: String,
    pub title: String,
    pub updated_at: i64,
}

pub struct BoardRows {
    pub groups: Vec<BoardGroupRow>,
    pub truncated_groups: u64,
    pub runs: Vec<RunRecord>,
    pub steps: Vec<StepRecord>,
    pub spans: Vec<SpanRecord>,
    pub usage: HashMap<String, SpanUsageView>,
    pub tool_event_rollups: HashMap<String, ToolEventRollup>,
    /// Earliest events per span. Rollups include rows beyond this preview.
    pub events_page: HashMap<String, Vec<ToolEventRecord>>,
    pub decisions: Vec<DecisionRecord>,
}

pub(in crate::storage) fn ensure_rollup_index(conn: &Connection) -> rusqlite::Result<()> {
    // Migration 0002 is frozen. Install the covering index once at startup, not on the read path.
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_tool_events_span_shape ON tool_events(span_id, shape_type)",
    )
}

impl Storage {
    pub async fn board_rows(&self, scope: BoardScope) -> Result<BoardRows, AppError> {
        validate_limit(&scope)?;
        self.read(move |conn| {
            let tx = conn.unchecked_transaction().map_err(db_error)?;
            let result = read_rows(&tx, &scope, None)?;
            tx.commit().map_err(db_error)?;
            Ok(result)
        })
        .await
    }

    pub(crate) async fn board_snapshot_rows(
        &self,
        scope: BoardScope,
    ) -> Result<(BoardRows, HashMap<String, OrchestrationRunView>), AppError> {
        validate_limit(&scope)?;
        self.read(move |conn| {
            let tx = conn.unchecked_transaction().map_err(db_error)?;
            let rows = read_rows(&tx, &scope, None)?;
            let mut review_data = HashMap::new();
            // Execution lanes need card state even after the model span ends.
            for step in &rows.steps {
                if matches!(
                    step.view.kind,
                    StepKind::R2Review | StepKind::R3Review | StepKind::Execution
                ) && step.view.span_id.is_some()
                    && !review_data.contains_key(&step.run_id)
                {
                    review_data.insert(
                        step.run_id.clone(),
                        orchestration::run_view(&tx, &step.run_id)?,
                    );
                }
            }
            tx.commit().map_err(db_error)?;
            Ok((rows, review_data))
        })
        .await
    }
}

fn validate_limit(scope: &BoardScope) -> Result<(), AppError> {
    if (1..=20).contains(&scope.limit) {
        Ok(())
    } else {
        Err(AppError::new(
            ErrorCode::InvalidArgument,
            "limit must be in 1..=20",
        ))
    }
}

pub(crate) fn read_rows(
    conn: &Connection,
    scope: &BoardScope,
    run_id: Option<&str>,
) -> Result<BoardRows, AppError> {
    let mut stmt = conn.prepare_cached(
        "WITH scoped_sessions AS MATERIALIZED (
             SELECT id, project_id, title FROM sessions
             WHERE (?1 IS NULL OR project_id = ?1) AND (?2 IS NULL OR id = ?2)
         ), groups AS (
             SELECT r.id AS run_id, s.id AS session_id, s.project_id, s.title, r.updated_at AS activity
             FROM scoped_sessions s JOIN orchestration_runs r ON r.session_id = s.id
             WHERE (?6 IS NULL OR r.id = ?6) AND (NOT ?3
                OR EXISTS (SELECT 1 FROM decisions d WHERE d.run_id = r.id AND d.state = 'pending')
                OR EXISTS (
                    SELECT 1 FROM execution_spans e WHERE e.session_id = s.id
                      AND e.turn_id = r.turn_id AND e.state = 'waiting_user'
                ))
             UNION ALL
             SELECT NULL, s.id, s.project_id, s.title,
                    MAX(MAX(e.queued_at, COALESCE(e.dispatched_at, e.queued_at),
                            COALESCE(e.started_at, e.queued_at), COALESCE(e.ended_at, e.queued_at)))
             FROM scoped_sessions s JOIN execution_spans e ON e.session_id = s.id
             WHERE ?6 IS NULL AND NOT EXISTS (SELECT 1 FROM orchestration_runs r WHERE r.turn_id = e.turn_id)
             GROUP BY s.id
             HAVING NOT ?3 OR MAX(e.state = 'waiting_user')
         )
         SELECT run_id, session_id, project_id, title, activity, count(*) OVER ()
         FROM groups WHERE ?4 IS NULL OR activity >= ?4
         ORDER BY activity DESC, session_id DESC, run_id DESC LIMIT ?5",
    ).map_err(db_error)?;
    let selected: Vec<(BoardGroupRow, u64)> = stmt
        .query_map(
            params![
                scope.project_id,
                scope.session_id,
                scope.only_waiting,
                scope.since,
                scope.limit,
                run_id,
            ],
            |row| {
                Ok((
                    BoardGroupRow {
                        run_id: row.get(0)?,
                        session_id: row.get(1)?,
                        project_id: row.get(2)?,
                        title: row.get(3)?,
                        updated_at: row.get(4)?,
                    },
                    read_count(row, 5)?,
                ))
            },
        )
        .map_err(db_error)?
        .collect::<rusqlite::Result<_>>()
        .map_err(db_error)?;
    let truncated_groups = selected
        .first()
        .map_or(0, |(_, total)| *total - selected.len() as u64);
    let groups: Vec<_> = selected.into_iter().map(|(group, _)| group).collect();
    let run_ids = encode_json(
        &groups
            .iter()
            .filter_map(|group| group.run_id.as_deref())
            .collect::<Vec<_>>(),
    )?;
    let direct_sessions = encode_json(
        &groups
            .iter()
            .filter(|group| group.run_id.is_none())
            .map(|group| &group.session_id)
            .collect::<Vec<_>>(),
    )?;
    let sessions = encode_json(
        &groups
            .iter()
            .map(|group| &group.session_id)
            .collect::<Vec<_>>(),
    )?;
    let in_run = "run_id IN (SELECT value FROM json_each(?1))";
    let runs = select(
        conn,
        &format!(
            "SELECT {} FROM orchestration_runs WHERE id IN (SELECT value FROM json_each(?1))",
            orchestration::COLUMNS,
        ),
        [&run_ids],
        orchestration::decode,
    )?;
    let steps = select(
        conn,
        &format!(
            "SELECT {} FROM orchestration_steps WHERE {in_run} ORDER BY run_id, seq",
            orchestration::STEP_COLUMNS,
        ),
        [&run_ids],
        orchestration::decode_step,
    )?;
    let decisions = select(
        conn,
        &format!(
            "SELECT {} FROM decisions WHERE ({in_run}) AND queued=0 ORDER BY run_id, created_at, id",
            decisions::COLUMNS,
        ),
        [&run_ids],
        decisions::decode,
    )?;
    let spans = select(
        conn,
        &format!(
            "{} LEFT JOIN orchestration_runs r ON r.turn_id = e.turn_id
         WHERE e.session_id IN (SELECT value FROM json_each(?1))
           AND (r.id IN (SELECT value FROM json_each(?2)) OR
               (r.id IS NULL AND e.session_id IN (SELECT value FROM json_each(?3))))
         ORDER BY e.queued_at, e.id",
            spans::SELECT,
        ),
        params![sessions, run_ids, direct_sessions],
        spans::decode,
    )?;

    let mut result = BoardRows {
        groups,
        truncated_groups,
        runs,
        steps,
        spans,
        decisions,
        usage: HashMap::new(),
        tool_event_rollups: HashMap::new(),
        events_page: HashMap::new(),
    };
    load_events(conn, &mut result)?;
    Ok(result)
}

fn load_events(conn: &Connection, result: &mut BoardRows) -> Result<(), AppError> {
    if result.spans.is_empty() {
        return Ok(());
    }
    // Range-scan counts by span. Subtract the sparse migration exclusions by ID afterwards
    // rather than probing the legacy index for every event in the range.
    let mut rollup = conn
        .prepare_cached(
            "SELECT (SELECT count(*) FROM tool_events WHERE span_id = ?1 AND shape_type = 'file'),
                (SELECT count(*) FROM tool_events WHERE span_id = ?1 AND shape_type = 'skill'),
                (SELECT count(*) FROM tool_events WHERE span_id = ?1 AND shape_type = 'mcp'),
                (SELECT count(*) FROM tool_events WHERE span_id = ?1 AND shape_type = 'tool'),
                (SELECT count(*) FROM tool_events WHERE span_id = ?1 AND shape_type = 'approval'),
                (SELECT count(*) FROM tool_events WHERE span_id = ?1 AND shape_type = 'subtask')",
        )
        .map_err(db_error)?;
    let mut preview = conn
        .prepare_cached(&format!(
            "SELECT {} FROM v_tool_events WHERE span_id = ?1 ORDER BY occurred_at, id LIMIT ?2",
            tool_events::EVENT_COLUMNS,
        ))
        .map_err(db_error)?;
    for span in &result.spans {
        let id = &span.view.id;
        if let Some(usage) = &span.view.usage {
            result.usage.insert(id.clone(), usage.clone());
        }
        let mut counts = rollup
            .query_row([id], |row| {
                Ok(ToolEventRollup {
                    total: 0,
                    file: read_count(row, 0)?,
                    skill: read_count(row, 1)?,
                    mcp: read_count(row, 2)?,
                    tool: read_count(row, 3)?,
                    approval: read_count(row, 4)?,
                    subtask: read_count(row, 5)?,
                })
            })
            .map_err(db_error)?;
        counts.total = counts.file
            + counts.skill
            + counts.mcp
            + counts.tool
            + counts.approval
            + counts.subtask;
        let events = preview
            .query_map(params![id, BOARD_SPAN_EVENT_LIMIT], tool_events::decode)
            .map_err(db_error)?
            .collect::<rusqlite::Result<_>>()
            .map_err(db_error)?;
        result.events_page.insert(id.clone(), events);
        result.tool_event_rollups.insert(id.clone(), counts);
    }
    let span_ids = encode_json(
        &result
            .spans
            .iter()
            .map(|span| &span.view.id)
            .collect::<Vec<_>>(),
    )?;
    let excluded = select(
        conn,
        "SELECT e.span_id, e.shape_type, count(*)
         FROM span_usage u CROSS JOIN tool_events e ON e.id = u.legacy_tool_event_id
         WHERE u.legacy_tool_event_id IS NOT NULL
           AND e.span_id IN (SELECT value FROM json_each(?1))
         GROUP BY e.span_id, e.shape_type",
        [&span_ids],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                read_tag::<ShapeType>(row, 1)?,
                read_count(row, 2)?,
            ))
        },
    )?;
    for (id, shape, count) in excluded {
        if let Some(rollup) = result.tool_event_rollups.get_mut(&id) {
            rollup.total -= count;
            let shape_count = match shape {
                ShapeType::File => &mut rollup.file,
                ShapeType::Skill => &mut rollup.skill,
                ShapeType::Mcp => &mut rollup.mcp,
                ShapeType::Tool => &mut rollup.tool,
                ShapeType::Approval => &mut rollup.approval,
                ShapeType::Subtask => &mut rollup.subtask,
            };
            *shape_count -= count;
        }
    }
    Ok(())
}

fn select<T>(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
    decode: impl FnMut(&Row<'_>) -> rusqlite::Result<T>,
) -> Result<Vec<T>, AppError> {
    let mut stmt = conn.prepare_cached(sql).map_err(db_error)?;
    let rows = stmt.query_map(params, decode).map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}
