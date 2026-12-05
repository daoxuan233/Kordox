#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use std::error::Error;

use arrangement_studio::{
    error::ErrorCode,
    ipc::dto::{
        BoardEventOrigin, BoardLane, BoardLaneRole, BoardSnapshotReq, DispatchKind, GroupPattern,
        ParserCapabilities, ReviewConfig, ShapeCounts, ShapeType, SpanState, WorkBoardSnapshot,
        WorkGroup,
    },
    paths::AppPaths,
    storage::Storage,
    telemetry::workboard::{concurrency, group_pattern, snapshot, SpanTimes},
};
use rusqlite::{params, Connection};
use serde::Deserialize;

type TestResult<T = ()> = Result<T, Box<dyn Error>>;

#[derive(Deserialize)]
struct ConcurrencyCase {
    name: String,
    spans: Vec<(Option<i64>, Option<i64>, bool)>,
    points: Vec<(i64, u32)>,
    stats: (u32, u64, u64, u32),
    pattern: GroupPattern,
}

#[test]
fn concurrency_goldens() -> TestResult {
    let cases: Vec<ConcurrencyCase> =
        serde_json::from_str(include_str!("fixtures/board/concurrency.json"))?;
    assert!(cases.len() >= 12);
    for case in cases {
        let spans: Vec<_> = case
            .spans
            .into_iter()
            .map(|(started_at, ended_at, active)| SpanTimes {
                started_at,
                ended_at,
                active,
            })
            .collect();
        let series = concurrency(&spans, 20);
        let points: Vec<_> = series.points.iter().map(|p| (p.t, p.level)).collect();
        assert_eq!(points, case.points, "{}", case.name);
        assert_eq!(
            (
                series.peak,
                series.serial_ms,
                series.parallel_ms,
                series.excluded_unrecorded
            ),
            case.stats,
            "{}",
            case.name
        );
        assert_eq!(group_pattern(&series), case.pattern, "{}", case.name);
    }
    Ok(())
}

struct Fixture {
    db: Storage,
    sql: Connection,
    _dir: tempfile::TempDir,
}

impl Fixture {
    fn new() -> TestResult<Self> {
        let dir = tempfile::tempdir()?;
        let paths = AppPaths {
            data_dir: dir.path().into(),
            db_path: dir.path().join("board.db"),
            log_dir: dir.path().join("logs"),
            config_dir: dir.path().join("config"),
            aliases_path: dir.path().join("aliases.json"),
            temp_dir: dir.path().join("tmp"),
            sandbox_work_dir: dir.path().join("sandbox-work"),
        };
        let db = Storage::init(&paths)?;
        let sql = Connection::open(paths.db_path)?;
        sql.pragma_update(None, "foreign_keys", true)?;
        sql.execute_batch(
            "INSERT INTO projects (id,name,root_path,created_at)
             VALUES ('p','Project','fixture-project',0),('p2','Other','other-fixture-project',0)",
        )?;
        Ok(Self { db, sql, _dir: dir })
    }
}

fn request() -> BoardSnapshotReq {
    BoardSnapshotReq {
        project_id: None,
        session_id: None,
        since: None,
        limit: 20,
        only_waiting: false,
    }
}

fn session(db: &Connection, id: &str, project: &str) -> TestResult {
    db.execute(
        "INSERT INTO sessions (id,project_id,title,status,created_at,updated_at)
         VALUES (?1,?2,?1,'idle',0,0)",
        params![id, project],
    )?;
    Ok(())
}

fn turn(db: &Connection, session: &str, id: &str) -> TestResult {
    db.execute(
        "INSERT INTO turns (id,session_id,seq,user_prompt,created_at)
         SELECT ?1,?2,COALESCE(MAX(seq),0)+1,'fixture prompt',0 FROM turns WHERE session_id=?2",
        params![id, session],
    )?;
    Ok(())
}

fn run(db: &Connection, turn: &str, id: &str, updated: i64) -> TestResult {
    db.execute(
        "INSERT INTO orchestration_runs (id,project_id,session_id,turn_id,state,route_mode,
         execution_mode,review_json,aliases_revision,created_at,updated_at,
         triage_level,triage_score_x10,triage_band,triage_reasons_json)
         SELECT ?1,s.project_id,s.id,t.id,'planning','auto','plan_only',?3,'v1',1,?4,
         'L2',45,'clear','[\"fixture reason\"]'
         FROM turns t JOIN sessions s ON s.id=t.session_id WHERE t.id=?2",
        params![
            id,
            turn,
            serde_json::to_string(&ReviewConfig::default())?,
            updated
        ],
    )?;
    Ok(())
}

type Times = (Option<i64>, Option<i64>, Option<i64>);

fn span(
    db: &Connection,
    id: &str,
    turn: &str,
    parent: Option<&str>,
    state: &str,
    times: Times,
    caps: ParserCapabilities,
) -> TestResult {
    let (dispatch, start, end) = times;
    db.execute(
        "INSERT INTO execution_spans (id,session_id,turn_id,parent_span_id,role,provider,
         executable,model_alias,cli_model,effort,exec_node,runner,aliases_revision,
         parser_caps_json,state,queued_at,dispatched_at,started_at,ended_at)
         SELECT ?1,session_id,id,?3,'gemini','google','agy','alias','model','medium',
         'local-win','local','v1',?4,?5,0,?6,?7,?8 FROM turns WHERE id=?2",
        params![
            id,
            turn,
            parent,
            serde_json::to_string(&caps)?,
            state,
            dispatch,
            start,
            end
        ],
    )?;
    Ok(())
}

fn step(db: &Connection, run: &str, span: &str, seq: u32, kind: &str) -> TestResult {
    db.execute(
        "INSERT INTO orchestration_steps
         (id,run_id,span_id,seq,phase,kind,role,state,created_at)
         VALUES ('step:'||?1,?2,?1,?3,CASE WHEN ?4='r2_review' THEN 'assign_tasks'
             ELSE 'planning' END,?4,'gemini','done',1)",
        params![span, run, seq, kind],
    )?;
    Ok(())
}

fn decision(
    db: &Connection,
    id: &str,
    run: &str,
    anchor: Option<&str>,
    at: i64,
    resolved: bool,
) -> TestResult {
    db.execute(
        "INSERT INTO decisions
         (id,run_id,anchor_span_id,kind,state,title,context_json,options_json,choice,note,created_at,resolved_at)
         VALUES (?1,?2,?3,'step_failure',CASE WHEN ?5 THEN 'resolved' ELSE 'pending' END,
                 ?1,'\"fixture context\"','[]',CASE WHEN ?5 THEN 'resume' END,
                 CASE WHEN ?5 THEN 'fixture receipt' END,?4,CASE WHEN ?5 THEN ?4+1 END)",
        params![id,run,anchor,at,resolved],
    )?;
    Ok(())
}

fn lane<'a>(group: &'a WorkGroup, key: &str) -> TestResult<&'a BoardLane> {
    Ok(group
        .lanes
        .iter()
        .find(|lane| lane.key == key)
        .ok_or("lane not found")?)
}

fn group<'a>(snapshot: &'a WorkBoardSnapshot, key: &str) -> TestResult<&'a WorkGroup> {
    Ok(snapshot
        .groups
        .iter()
        .find(|group| group.key == key)
        .ok_or("group not found")?)
}

#[tokio::test]
async fn dispatches_are_sorted_and_classified_within_each_parent() -> TestResult {
    let f = Fixture::new()?;
    session(&f.sql, "s", "p")?;
    turn(&f.sql, "s", "d")?;
    turn(&f.sql, "s", "t")?;
    run(&f.sql, "t", "r", 50)?;
    let caps = ParserCapabilities::default();
    span(
        &f.sql,
        "outside",
        "d",
        None,
        "done",
        (None, Some(10), Some(35)),
        caps,
    )?;
    span(
        &f.sql,
        "root",
        "t",
        Some("outside"),
        "done",
        (None, Some(1), Some(9)),
        caps,
    )?;
    for (seq, id, dispatch, start, end) in [
        (1, "a", Some(11), 10, 20),
        (2, "b", Some(9), 12, 19),
        (3, "relay", Some(21), 20, 30),
    ] {
        span(
            &f.sql,
            id,
            "t",
            Some("root"),
            "done",
            (dispatch, Some(start), Some(end)),
            caps,
        )?;
        step(&f.sql, "r", id, seq, "proposal")?;
    }
    span(
        &f.sql,
        "single",
        "t",
        Some("a"),
        "done",
        (None, Some(12), Some(15)),
        caps,
    )?;
    span(
        &f.sql,
        "touching",
        "t",
        Some("a"),
        "done",
        (Some(15), Some(15), Some(18)),
        caps,
    )?;
    let result = snapshot(&f.db, request()).await?;
    let orch = group(&result, "run:r")?;
    let edges: Vec<_> = orch
        .dispatches
        .iter()
        .map(|e| {
            (
                e.to_span_id.as_str(),
                e.from_span_id.as_deref(),
                e.at,
                e.kind,
            )
        })
        .collect();
    assert_eq!(
        edges,
        [
            ("b", Some("root"), Some(9), DispatchKind::Fanout),
            ("a", Some("root"), Some(11), DispatchKind::Fanout),
            ("touching", Some("a"), Some(15), DispatchKind::Relay),
            ("relay", Some("root"), Some(21), DispatchKind::Relay),
            ("root", None, None, DispatchKind::Single),
            ("single", Some("a"), None, DispatchKind::Single),
        ]
    );
    assert_eq!(orch.dispatches[0].label, "派出 · 并行 Planning");
    assert!(orch.dispatches[3].label.starts_with("串行接力"));
    let direct = group(&result, "session:s")?;
    assert_eq!(direct.dispatches[0].label, "派出 · 单轮对话");
    assert!(direct
        .lanes
        .iter()
        .all(|lane| lane.role != BoardLaneRole::Dispatcher));
    Ok(())
}

#[tokio::test]
async fn scoped_groups_union_all_spans_per_session_and_do_not_double_count_waiting() -> TestResult {
    let f = Fixture::new()?;
    session(&f.sql, "s", "p")?;
    session(&f.sql, "other", "p2")?;
    for (s, t) in [("s", "orch"), ("s", "direct"), ("other", "another")] {
        turn(&f.sql, s, t)?;
    }
    run(&f.sql, "orch", "r", 50)?;
    let c = ParserCapabilities::default();
    span(
        &f.sql,
        "worker",
        "orch",
        None,
        "running",
        (Some(2), Some(2), None),
        c,
    )?;
    span(
        &f.sql,
        "anchored",
        "orch",
        None,
        "waiting_user",
        (None, Some(3), None),
        c,
    )?;
    span(
        &f.sql,
        "independent",
        "orch",
        None,
        "waiting_user",
        (None, None, None),
        c,
    )?;
    span(
        &f.sql,
        "unrecorded",
        "orch",
        None,
        "done",
        (None, None, Some(6)),
        c,
    )?;
    span(
        &f.sql,
        "same-session",
        "direct",
        None,
        "running",
        (None, Some(5), None),
        c,
    )?;
    span(
        &f.sql,
        "other-session",
        "another",
        None,
        "done",
        (None, Some(12), Some(22)),
        c,
    )?;
    decision(&f.sql, "pending", "r", Some("anchored"), 12, false)?;
    decision(&f.sql, "no-anchor", "r", None, 13, true)?;
    decision(&f.sql, "resolved", "r", None, 14, true)?;
    let result = snapshot(&f.db, request()).await?;
    assert_eq!(
        result
            .groups
            .iter()
            .map(|g| g.key.as_str())
            .collect::<Vec<_>>(),
        ["run:r", "session:other", "session:s"]
    );
    assert_eq!((result.waiting_count, result.running_sessions), (2, 1));
    assert_eq!(result.session_concurrency.peak, 2);
    assert_eq!(result.session_concurrency.parallel_ms, 10);
    assert_eq!(result.session_concurrency.excluded_unrecorded, 1);
    let orch = group(&result, "run:r")?;
    assert_eq!(orch.waiting_count, 2);
    assert_eq!(orch.concurrency.peak, 2);
    let dispatcher = lane(orch, "dispatcher:r")?;
    assert_eq!(dispatcher.role, BoardLaneRole::Dispatcher);
    assert_eq!(dispatcher.segments[0].started_at, Some(1));
    assert_eq!(dispatcher.segments[0].ended_at, Some(result.generated_at));
    assert_eq!(dispatcher.counts.tool, Some(1));
    assert_eq!(dispatcher.counts.approval, Some(2));
    assert_eq!(dispatcher.events[0].origin, BoardEventOrigin::Orchestrator);
    let triage: serde_json::Value = serde_json::from_str(
        dispatcher.events[0]
            .detail
            .as_deref()
            .ok_or("missing triage")?,
    )?;
    assert_eq!(triage["scoreX10"], 45);
    assert_eq!(triage["reasons"][0], "fixture reason");
    let receipt = dispatcher
        .events
        .iter()
        .find(|e| e.decision_id.as_deref() == Some("resolved"))
        .ok_or("missing receipt")?;
    assert!(receipt
        .detail
        .as_deref()
        .is_some_and(|d| d.contains("fixture receipt")));
    assert_eq!(receipt.duration_ms, None);
    assert_eq!(lane(orch, "anchored")?.counts.approval, Some(1));
    assert_eq!(
        lane(orch, "independent")?.segments[0].state,
        SpanState::WaitingUser
    );
    assert_eq!(lane(orch, "independent")?.segments[0].started_at, None);
    assert_eq!(lane(orch, "worker")?.segments[0].ended_at, None);

    let scope = BoardSnapshotReq {
        project_id: Some("p".into()),
        session_id: Some("s".into()),
        since: Some(50),
        only_waiting: true,
        ..request()
    };
    let filtered = snapshot(&f.db, scope.clone()).await?;
    assert_eq!(filtered.groups.len(), 1);
    assert_eq!(filtered.groups[0].key, "run:r");
    assert_eq!(filtered.session_concurrency.peak, 1);
    for scope in [
        BoardSnapshotReq {
            since: Some(51),
            ..scope.clone()
        },
        BoardSnapshotReq {
            project_id: Some("p2".into()),
            ..scope.clone()
        },
        BoardSnapshotReq {
            session_id: Some("other".into()),
            ..scope
        },
    ] {
        assert!(snapshot(&f.db, scope).await?.groups.is_empty());
    }
    Ok(())
}

const PARSER_SHAPES: [&str; 5] = ["file", "skill", "mcp", "tool", "subtask"];

fn event(db: &Connection, span: &str, n: u32, shape: &str) -> TestResult {
    db.execute(
        "INSERT INTO tool_events
         (id,span_id,shape_type,title,target,source_seq,occurred_at)
         VALUES (?1||':'||?2,?1,?3,?3,'sample.txt',?2,?2)",
        params![span, n, shape],
    )?;
    Ok(())
}

fn counts(c: &ShapeCounts) -> [Option<u32>; 6] {
    [c.file, c.skill, c.mcp, c.tool, c.approval, c.subtask]
}

#[tokio::test]
async fn shape_count_matrix_uses_exact_capabilities_not_event_presence() -> TestResult {
    let f = Fixture::new()?;
    session(&f.sql, "s", "p")?;
    turn(&f.sql, "s", "direct")?;
    turn(&f.sql, "s", "orch")?;
    run(&f.sql, "orch", "r", 10)?;
    for t in ["direct", "orch"] {
        for mask in 0..8 {
            let caps = ParserCapabilities {
                file: mask & 1 != 0,
                skill: mask & 2 != 0,
                mcp: mask & 4 != 0,
                usage: true,
                duration: true,
            };
            for present in [false, true] {
                let id = format!("{t}:{mask}:{present}");
                span(&f.sql, &id, t, None, "done", (None, Some(5), Some(5)), caps)?;
                if present {
                    for (i, shape) in PARSER_SHAPES.into_iter().enumerate() {
                        event(&f.sql, &id, i as u32, shape)?;
                    }
                    event(&f.sql, &id, 5, "approval")?;
                    if t == "orch" {
                        decision(&f.sql, &format!("d:{id}"), "r", Some(&id), 3, true)?;
                    }
                }
            }
        }
    }
    let result = snapshot(&f.db, request()).await?;
    for (t, g) in [
        ("direct", group(&result, "session:s")?),
        ("orch", group(&result, "run:r")?),
    ] {
        assert_eq!(g.pattern, GroupPattern::Idle);
        assert!(g.concurrency.points.is_empty());
        for mask in 0..8 {
            for present in [false, true] {
                let id = format!("{t}:{mask}:{present}");
                let lane = lane(g, &id)?;
                let n = u32::from(present);
                let orch = t == "orch";
                assert_eq!(
                    counts(&lane.counts),
                    [
                        (mask & 1 != 0).then_some(n),
                        (mask & 2 != 0).then_some(n),
                        (mask & 4 != 0).then_some(n),
                        (mask != 0).then_some(n),
                        orch.then_some(n),
                        orch.then_some(n),
                    ],
                    "{id}"
                );
                assert_eq!(
                    lane.events.len(),
                    if present { 5 + usize::from(orch) } else { 0 }
                );
            }
        }
    }
    Ok(())
}

#[tokio::test]
async fn event_preview_caps_both_lane_types_but_counts_full_sql_results() -> TestResult {
    let f = Fixture::new()?;
    session(&f.sql, "s", "p")?;
    turn(&f.sql, "s", "t")?;
    run(&f.sql, "t", "r", 600)?;
    let caps = ParserCapabilities {
        file: true,
        usage: true,
        ..ParserCapabilities::default()
    };
    span(
        &f.sql,
        "a",
        "t",
        None,
        "done",
        (None, Some(2), Some(4)),
        caps,
    )?;
    for n in 0..505 {
        event(&f.sql, "a", n, if n < 500 { "tool" } else { "file" })?;
    }
    for n in 0..503 {
        decision(&f.sql, &format!("d{n:03}"), "r", None, 5 + n, true)?;
    }
    decision(&f.sql, "anchor", "r", Some("a"), 2, false)?;
    f.sql.execute_batch(
        "UPDATE tool_events SET duration_ms=0,tokens_in=0,title='Usage' WHERE id='a:0';
         INSERT INTO tool_events (id,span_id,shape_type,title,tokens_in,occurred_at)
             VALUES ('old-usage','a','tool','Usage',99,3);
         INSERT INTO span_usage (span_id,tokens_in,occurred_at,origin,legacy_tool_event_id)
             VALUES ('a',99,3,'m1_tool_event','old-usage')",
    )?;
    let result = snapshot(&f.db, request()).await?;
    let g = group(&result, "run:r")?;
    let a = lane(g, "a")?;
    let raw_counts: (u32, u32) = f.sql.query_row(
        "SELECT count(*) FILTER (WHERE shape_type='file'),count(*) FILTER (WHERE shape_type='tool')
         FROM v_tool_events WHERE span_id='a'",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    assert_eq!(raw_counts, (5, 500));
    assert_eq!(
        (a.counts.file, a.counts.tool, a.counts.approval),
        (Some(raw_counts.0), Some(raw_counts.1), Some(1))
    );
    assert_eq!((a.events.len(), a.events_truncated), (500, 6));
    assert_eq!(a.events[0].id, "a:0");
    assert_eq!(a.events[0].source_seq, Some(0));
    assert_eq!(a.events[0].duration_ms, Some(0));
    assert_eq!(a.events[0].tokens_in, Some(0));
    assert_eq!(a.events[1].tokens_in, None);
    assert_eq!(a.events[1].duration_ms, None);
    assert!(!a.events.iter().any(|e| e.id == "old-usage"));
    let dispatcher = lane(g, "dispatcher:r")?;
    assert_eq!(
        (dispatcher.events.len(), dispatcher.events_truncated),
        (500, 4)
    );
    assert_eq!(dispatcher.counts.approval, Some(503));
    assert_eq!(g.concurrency.peak, 1);
    Ok(())
}

#[tokio::test]
async fn r2_counts_one_observed_verdict_per_card_without_creating_span_time() -> TestResult {
    let f = Fixture::new()?;
    session(&f.sql, "s", "p")?;
    turn(&f.sql, "s", "t")?;
    run(&f.sql, "t", "r", 21)?;
    let c = ParserCapabilities::default();
    span(
        &f.sql,
        "old",
        "t",
        None,
        "done",
        (None, Some(5), Some(5)),
        c,
    )?;
    span(
        &f.sql,
        "new",
        "t",
        None,
        "done",
        (None, Some(10), Some(10)),
        c,
    )?;
    step(&f.sql, "r", "old", 1, "r2_review")?;
    step(&f.sql, "r", "new", 2, "r2_review")?;
    f.sql.execute_batch(
        "INSERT INTO task_cards (id,run_id,card_key,seq,title,goal,write_scope_json,acceptance_json,
          stage,r2_result,r2_note,r3_limit,created_at,updated_at)
         VALUES ('card','r','TC-01',1,'title','goal','[]','[]','r2_result','passed','note',2,7,20),
                ('open-card','r','TC-02',2,'title','goal','[]','[]','r2_review',NULL,NULL,2,7,20);
         INSERT INTO review_rounds (id,run_id,gate,round,reviewer_role,reviewer_step_id,
            task_card_id,verdict,created_at,decided_at)
         VALUES ('early','r','r2',1,'gemini','step:old','card','changes_requested',7,8),
                ('later','r','r2',2,'gemini','step:new','card','pass',8,10),
                ('open','r','r2',1,'gemini','step:old','open-card',NULL,11,NULL)",
    )?;
    let result = snapshot(&f.db, request()).await?;
    let g = group(&result, "run:r")?;
    let old = lane(g, "old")?;
    let new = lane(g, "new")?;
    assert_eq!(old.counts.subtask, Some(0));
    assert_eq!(new.counts.subtask, Some(1));
    assert_eq!(new.events.len(), 1);
    assert_eq!(new.events[0].shape, ShapeType::Subtask);
    assert_eq!(new.events[0].origin, BoardEventOrigin::Orchestrator);
    assert_eq!(new.events[0].occurred_at, 10);
    assert_eq!(new.events[0].target.as_deref(), Some("TC-01"));
    assert_eq!(result.session_concurrency.peak, 0);
    Ok(())
}

#[tokio::test]
async fn caps_groups_at_twenty_and_reports_scope_truncation() -> TestResult {
    let f = Fixture::new()?;
    for index in 0..22 {
        let id = format!("s{index:02}");
        session(&f.sql, &id, "p")?;
        turn(&f.sql, &id, &id)?;
        span(
            &f.sql,
            &id,
            &id,
            None,
            "done",
            (None, Some(1), Some(index + 2)),
            ParserCapabilities::default(),
        )?;
    }
    let result = snapshot(&f.db, request()).await?;
    assert_eq!((result.groups.len(), result.truncated_groups), (20, 2));
    assert_eq!(result.groups[0].session_id, "s21");
    assert_eq!(result.groups[19].session_id, "s02");
    let scoped = snapshot(
        &f.db,
        BoardSnapshotReq {
            since: Some(18),
            limit: 3,
            ..request()
        },
    )
    .await?;
    assert_eq!((scoped.groups.len(), scoped.truncated_groups), (3, 3));
    let invalid = snapshot(
        &f.db,
        BoardSnapshotReq {
            limit: 21,
            ..request()
        },
    )
    .await;
    assert!(matches!(invalid, Err(e) if e.code == ErrorCode::InvalidArgument));
    Ok(())
}

#[cfg(not(debug_assertions))]
#[tokio::test]
async fn board_snapshot_release_5000_events() -> TestResult {
    use std::time::{Duration, Instant};

    let mut f = Fixture::new()?;
    let tx = f.sql.transaction()?;
    let caps = ParserCapabilities {
        file: true,
        skill: true,
        mcp: true,
        ..ParserCapabilities::default()
    };
    for n in 0..20 {
        let id = format!("s{n:02}");
        session(&tx, &id, "p")?;
        turn(&tx, &id, &id)?;
        if n % 2 == 0 {
            run(&tx, &id, &id, 260)?;
        }
        for (lane_index, amount) in [84, 83, 83].into_iter().enumerate() {
            let span_id = format!("{id}-{lane_index}");
            span(
                &tx,
                &span_id,
                &id,
                None,
                "done",
                (Some(10), Some(12), Some(260)),
                caps,
            )?;
            if n % 2 == 0 && lane_index == 0 {
                step(&tx, &id, &span_id, 1, "r2_review")?;
            }
            for i in 0..amount {
                event(&tx, &span_id, i, PARSER_SHAPES[i as usize % 5])?;
            }
        }
    }
    tx.commit()?;
    let count: u32 = f
        .sql
        .query_row("SELECT count(*) FROM v_tool_events", [], |row| row.get(0))?;
    assert_eq!(count, 5000);

    let mut samples = Vec::with_capacity(16);
    for _ in 0..16 {
        let start = Instant::now();
        let result = snapshot(&f.db, request()).await?;
        samples.push(start.elapsed());
        assert_eq!(result.groups.len(), 20);
        let events = result
            .groups
            .iter()
            .flat_map(|g| &g.lanes)
            .flat_map(|l| &l.events);
        assert_eq!(
            events
                .filter(|e| e.origin == BoardEventOrigin::Parser)
                .count(),
            5000
        );
    }
    let first = samples[0].as_secs_f64() * 1_000.0;
    let millis: Vec<_> = samples.iter().map(|t| t.as_secs_f64() * 1_000.0).collect();
    samples.sort_unstable();
    let p50 = samples[7].as_secs_f64() * 1_000.0;
    let p95 = samples[15].as_secs_f64() * 1_000.0;
    println!("board_snapshot release: 20 groups, 5000 parser events plus 10 triage events; first={first:.3} ms, p50={p50:.3} ms, p95/max={p95:.3} ms, samples={millis:.3?} ms");
    assert!(
        samples[15] < Duration::from_millis(50),
        "worst sample: {p95:.3} ms"
    );
    Ok(())
}
