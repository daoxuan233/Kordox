#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use std::{error::Error, time::Instant};

use arrangement_studio::{
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{
        CardExecState, DecisionChoiceKind, DecisionKind, DecisionOption, DecisionState, Effort,
        ExecutionMode, OrchestrationState, ParserCapabilities, R3Limit, ReviewConfig, ReviewGate,
        ReviewRoundView, ReviewVerdict, Role, RouteMode, RoutePins, RunnerKind, SettingsUpdateReq,
        ShapeType, SpanState, StepKind, StepPhase, StepState, StepView, TaskCardStage,
        TaskCardView, TriageBand, TriageLevel, TriageView,
    },
    paths::AppPaths,
    storage::{
        repo::{
            board::{BoardScope, BOARD_SPAN_EVENT_LIMIT},
            decisions::{DecisionActor, NewDecision},
            orchestration::{DecisionWrite, NewRun, RunPatch, StepWrite},
            spans::{NewSpan, SpanCompletion, SpanUsage},
            tool_events::ToolEvent,
        },
        Storage,
    },
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use rusqlite::Connection;
use serde_json::{json, to_value};
use sha2::{Digest, Sha256};

type TestResult = Result<(), Box<dyn Error>>;

struct Fixture {
    _dir: tempfile::TempDir,
    paths: AppPaths,
}

impl Fixture {
    fn new() -> Result<Self, Box<dyn Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path();
        let paths = AppPaths {
            data_dir: path.to_path_buf(),
            db_path: path.join("arrangement.db"),
            log_dir: path.join("logs"),
            config_dir: path.join("config"),
            aliases_path: path.join("aliases.json"),
            temp_dir: path.join("tmp"),
            sandbox_work_dir: path.join("sandbox-work"),
        };
        Ok(Self { _dir: dir, paths })
    }

    fn open(&self) -> Result<Storage, AppError> {
        Storage::init(&self.paths)
    }

    fn sql(&self) -> rusqlite::Result<Connection> {
        Connection::open(&self.paths.db_path)
    }

    async fn seed(&self) -> Result<(Storage, String), Box<dyn Error>> {
        let db = self.open()?;
        self.sql()?.execute(
            "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p','Project','root',0)",
            [],
        )?;
        let session = db.create_session("p", "Session".into()).await?;
        Ok((db, session.id))
    }
}

fn run(session_id: &str) -> NewRun {
    NewRun {
        session_id: session_id.into(),
        user_prompt: "Build this".into(),
        refs: vec!["src/a".into()],
        mode: RouteMode::Auto,
        execution: ExecutionMode::PlanOnly,
        pins: RoutePins::default(),
        review: ReviewConfig::default(),
        aliases_revision: "v1".into(),
        route: vec![],
        triage: Some(TriageView {
            level: TriageLevel::L2,
            score_x10: 45,
            reasons: vec!["Fixture".into()],
            band: TriageBand::Clear,
            llm_reviewed: false,
            llm_span_id: None,
        }),
    }
}

fn span(turn_id: &str, executable: &str, runner: RunnerKind, usage: bool) -> NewSpan {
    NewSpan {
        slot: None,
        seat: None,
        turn_id: turn_id.into(),
        parent_span_id: None,
        role: Role::Claude,
        provider: "anthropic".into(),
        executable: executable.into(),
        model_alias: "alias".into(),
        cli_model: "model".into(),
        effort: Effort::Medium,
        exec_node: "node".into(),
        runner,
        aliases_revision: "v1".into(),
        parser_caps: ParserCapabilities {
            usage,
            ..Default::default()
        },
    }
}

fn decision(id: &str) -> DecisionWrite {
    DecisionWrite::Insert(NewDecision {
        id: id.into(),
        kind: DecisionKind::StepFailure,
        task_card_id: None,
        step_id: None,
        anchor_span_id: None,
        title: "Step failed".into(),
        context: "Fixture".into(),
        options: vec![DecisionOption {
            choice: DecisionChoiceKind::Stop,
            label: "Stop".into(),
            recommended: false,
            requires_confirm: true,
            disabled_reason: None,
        }],
    })
}

fn awaiting(state: OrchestrationState) -> RunPatch {
    RunPatch {
        state: Some(OrchestrationState::AwaitingDecision),
        resume_state: Some(Some(state)),
        ..Default::default()
    }
}

fn err<T>(result: Result<T, AppError>) -> ErrorCode {
    match result {
        Ok(_) => panic!("expected an application error"),
        Err(error) => error.code,
    }
}

fn card(id: &str) -> TaskCardView {
    TaskCardView {
        verify_state: None,
        verify_round: None,
        verify_mode: None,
        id: id.into(),
        card_key: "TC-01".into(),
        seq: 1,
        revision: 1,
        title: "Task".into(),
        goal: "Build".into(),
        write_scope: vec!["src/a".into()],
        acceptance: vec!["Tests".into()],
        depends_on: vec![],
        effort_hint: Some(Effort::High),
        stage: TaskCardStage::Dispatched,
        r2_result: None,
        r2_note: None,
        exec_state: CardExecState::Running,
        risk_flags: vec![],
        attempts: 1,
        r3_limit: R3Limit::Two,
        r3_extra_rounds: 0,
        outputs: vec![],
        updated_at: 0,
        rev: 0,
    }
}

fn step(id: &str, card_id: &str, span_id: &str) -> StepWrite {
    StepWrite {
        step: StepView {
            slot: None,
            workflow_node_id: None,
            id: id.into(),
            seq: 1,
            phase: StepPhase::Execution,
            kind: StepKind::Execution,
            role: Role::Claude,
            round: 0,
            attempt: 1,
            task_card_id: Some(card_id.into()),
            subject_step_id: None,
            span_id: Some(span_id.into()),
            state: StepState::Running,
            output_summary: None,
            output_error: None,
            created_at: 10,
            started_at: Some(11),
            ended_at: None,
        },
        output_json: Some(json!({"summary":"Recorded output","other":true})),
    }
}

fn completion(text: &str) -> SpanCompletion {
    SpanCompletion {
        state: SpanState::Done,
        exit_code: Some(0),
        error_code: None,
        external_approval_only: false,
        error_message: None,
        final_text: Some(text.into()),
    }
}

fn event(time: i64, seq: u64, detail: Option<&str>) -> ToolEvent {
    ToolEvent {
        shape_type: ShapeType::Tool,
        title: "Usage".into(),
        target: Some("real tool".into()),
        duration_ms: Some(0),
        tokens_in: None,
        tokens_out: None,
        usage_raw: None,
        detail_text: detail.map(str::to_owned),
        source_seq: Some(seq),
        occurred_at: time,
    }
}

#[tokio::test]
async fn concurrent_run_creation_and_transition_use_revision_and_rollback() -> TestResult {
    let fixture = Fixture::new()?;
    let (db, session) = fixture.seed().await?;
    let (a, b) = tokio::join!(db.create_run(run(&session)), db.create_run(run(&session)));
    let record = match (a, b) {
        (Ok(record), Err(error)) | (Err(error), Ok(record)) => {
            assert_eq!(error.code, ErrorCode::OrchInvalidTransition);
            record.view
        }
        _ => panic!("exactly one active run must be created"),
    };
    assert_eq!(db.list_turns(&session).await?.len(), 1);
    let id = &record.id;
    let (a, b) = tokio::join!(
        db.apply_transition(
            id,
            record.rev,
            RunPatch::default(),
            vec![],
            vec![],
            vec![],
            vec![]
        ),
        db.apply_transition(
            id,
            record.rev,
            RunPatch::default(),
            vec![],
            vec![],
            vec![],
            vec![]
        ),
    );
    match (a, b) {
        (Ok(record), Err(error)) | (Err(error), Ok(record)) => {
            assert_eq!(error.code, ErrorCode::OrchInvalidTransition);
            assert_eq!(record.view.rev, 1);
        }
        _ => panic!("exactly one write must match the run revision"),
    }
    let invalid_id = new_id();
    assert_eq!(
        err(db
            .apply_transition(
                id,
                1,
                RunPatch::default(),
                vec![],
                vec![card(&invalid_id)],
                vec![decision("duplicate-id"), decision("duplicate-id")],
                vec![]
            )
            .await),
        ErrorCode::DbError,
    );
    let after = db.get_run_view(id).await?;
    assert_eq!(after.rev, 1);
    assert!(after.task_cards.is_empty());
    assert!(after.decisions.is_empty());
    assert_eq!(after.queued_decision_count, 0);
    db.apply_transition(
        id,
        1,
        RunPatch {
            state: Some(OrchestrationState::Completed),
            ..Default::default()
        },
        vec![],
        vec![],
        vec![],
        vec![],
    )
    .await?;
    assert!(db.active_runs().await?.is_empty());
    assert!(db.get_run_view(id).await?.ended_at.is_some());
    db.create_run(run(&session)).await?;
    assert_eq!(db.list_turns(&session).await?.len(), 2);
    assert_eq!(err(db.get_run_view("unknown").await), ErrorCode::NotFound);
    Ok(())
}

#[tokio::test]
async fn decisions_are_atomically_resolved_and_guarded_by_pending_index() -> TestResult {
    let fixture = Fixture::new()?;
    let (db, session) = fixture.seed().await?;
    let id = db.create_run(run(&session)).await?.view.id;
    db.apply_transition(
        &id,
        0,
        awaiting(OrchestrationState::Planning),
        vec![],
        vec![],
        vec![decision("pending")],
        vec![],
    )
    .await?;
    assert!(fixture.sql()?.execute(
        "INSERT INTO decisions (id,run_id,kind,state,title,context_json,options_json,created_at)
         VALUES ('duplicate',?1,'step_failure','pending','Duplicate','null','[]',0)", [&id],
    ).is_err());
    let resolve = |rev| {
        db.resolve_decision(
            "pending",
            rev,
            DecisionChoiceKind::Stop,
            Some(json!({"confirmed":true})),
            Some("Reviewed".into()),
            DecisionActor::User,
        )
    };
    assert_eq!(err(resolve(1).await), ErrorCode::DecisionStale);
    let (a, b) = tokio::join!(resolve(0), resolve(0));
    match (a, b) {
        (Ok(record), Err(error)) | (Err(error), Ok(record)) => {
            assert_eq!(error.code, ErrorCode::DecisionStale);
            assert_eq!(record.view.rev, 1);
            assert_eq!(record.view.state, DecisionState::Resolved);
            assert_eq!(record.view.note.as_deref(), Some("Reviewed"));
            assert_eq!(record.choice_json, Some(json!({"confirmed":true})));
            assert!(matches!(record.actor, Some(DecisionActor::User)));
        }
        _ => panic!("exactly one resolution must succeed"),
    }
    assert_eq!(err(resolve(1).await), ErrorCode::DecisionStale);
    db.apply_transition(
        &id,
        1,
        RunPatch::default(),
        vec![],
        vec![],
        vec![decision("replacement")],
        vec![],
    )
    .await?;
    let detail = to_value(db.session_detail(&session).await?)?;
    assert_eq!(
        detail["turns"][0]["orchestration"]["pendingDecisionId"],
        "replacement"
    );
    Ok(())
}

#[tokio::test]
async fn complete_span_isolates_reply_and_round_trips_history() -> TestResult {
    let fixture = Fixture::new()?;
    let (db, session) = fixture.seed().await?;
    let record = db.create_run(run(&session)).await?.view;
    let child = db
        .create_span(span(&record.turn_id, "agy", RunnerKind::Local, true))
        .await?
        .view
        .id;
    let summary = db
        .create_span(span(
            &record.turn_id,
            "remote",
            RunnerKind::from("test-remote"),
            true,
        ))
        .await?
        .view
        .id;
    let child = db.mark_span_dispatched(&child).await?.view;
    assert!(child.dispatched_at.is_some());
    let card_id = new_id();
    let step_id = new_id();
    let mut review_step = step("review-step", &card_id, &summary);
    review_step.step.seq = 2;
    review_step.step.kind = StepKind::R3Review;
    review_step.step.subject_step_id = Some(step_id.clone());
    db.apply_transition(
        &record.id,
        0,
        RunPatch::default(),
        vec![review_step, step(&step_id, &card_id, &child.id)],
        vec![card(&card_id)],
        vec![decision("decision")],
        vec![ReviewRoundView {
            reviewer_slot: None,
            id: "review".into(),
            gate: ReviewGate::R3,
            round: 1,
            reviewer_role: Role::Claude,
            reviewer_step_id: "review-step".into(),
            subject_step_id: Some(step_id.clone()),
            task_card_id: Some(card_id.clone()),
            verdict: Some(ReviewVerdict::Pass),
            points: vec![],
            authorized_by_decision_id: None,
            created_at: 10,
            decided_at: Some(11),
        }],
    )
    .await?;
    fixture.sql()?.execute(
        "INSERT INTO sandbox_outputs (id,run_id,task_card_id,step_id,attempt,rel_path,
            change_kind,in_scope,bytes,created_at) VALUES ('out',?1,?2,?3,1,'src/a','added',1,0,10)",
        [&record.id, &card_id, &step_id],
    )?;
    db.set_turn_reply(
        &record.turn_id,
        Some("Controller report".into()),
        Some(summary.clone()),
    )
    .await?;
    let fixture_events = db
        .append_tool_events(
            &child.id,
            vec![event(50, 1, Some(r#"{"callId":"tool-1","ok":false}"#))],
        )
        .await?;
    let live = db.list_tool_events_page(&child.id, None, 500).await?;
    assert_eq!(live.items[0].id, fixture_events[0].id);
    assert_eq!(live.items[0].source_seq, fixture_events[0].event.source_seq);
    let sha: [u8; 32] = Sha256::digest(b"exact\r\n").into();
    fixture.sql()?.execute(
        "INSERT INTO agent_transcripts (span_id,seq,stream,line,raw_bytes,received_at)
         VALUES (?1,1,'stdout','exact',?2,50)",
        rusqlite::params![child.id, &b"exact\r\n"[..]],
    )?;
    let completed = db
        .complete_span(
            &child.id,
            completion("Child text"),
            sha,
            Some(SpanUsage {
                input: Some(0),
                output: None,
                cached: Some(5),
                source_seq: 2,
                occurred_at: 51,
            }),
        )
        .await?;
    assert_eq!(completed.view.dispatched_at, child.dispatched_at);
    let step = completed.view.step.ok_or("no linked step")?;
    assert_eq!(step.step_id, step_id);
    assert_eq!(step.task_card_key.as_deref(), Some("TC-01"));
    assert_eq!(db.list_tool_events(&child.id).await?.len(), 1);
    let parser_origin: String = fixture.sql()?.query_row(
        "SELECT origin FROM span_usage WHERE span_id = ?1",
        [&child.id],
        |row| row.get(0),
    )?;
    assert_eq!(parser_origin, "parser");
    let empty_hash = Sha256::digest(b"").into();
    db.complete_span(
        &summary,
        completion("Internal report span"),
        empty_hash,
        None,
    )
    .await?;
    let plain_turn = db
        .append_turn(&session, "Direct prompt".into(), vec![])
        .await?;
    let plain = db
        .create_span(span(&plain_turn.id, "plain", RunnerKind::Local, false))
        .await?
        .view
        .id;
    db.complete_span(&plain, completion("Direct reply"), empty_hash, None)
        .await?;
    let direct_turn = db
        .append_turn(&session, "Legacy replay".into(), vec![])
        .await?;
    let direct = db
        .create_span(span(&direct_turn.id, "agy", RunnerKind::Local, true))
        .await?
        .view
        .id;
    db.complete_span(
        &direct,
        completion("Legacy replay reply"),
        empty_hash,
        Some(SpanUsage {
            input: Some(9),
            output: None,
            cached: None,
            source_seq: 1,
            occurred_at: 52,
        }),
    )
    .await?;
    let stored_events: i64 = fixture.sql()?.query_row(
        "SELECT count(*) FROM tool_events WHERE span_id = ?1",
        [&direct],
        |row| row.get(0),
    )?;
    assert_eq!(stored_events, 0);
    assert!(db
        .list_tool_events_page(&direct, None, 500)
        .await?
        .items
        .is_empty());
    let m1_replay = db.list_tool_events(&direct).await?;
    assert_eq!(m1_replay.len(), 1);
    assert_eq!(m1_replay[0].event.title, "Usage");
    assert_eq!(m1_replay[0].event.tokens_in, Some(9));
    let usage = db
        .usage_for(&[child.id.clone(), plain, summary.clone()])
        .await?;
    assert_eq!(usage.len(), 1);
    assert_eq!(usage[&child.id].tokens_in, Some(0));
    assert_eq!(usage[&child.id].tokens_out, None);
    let result = db.get_run_view(&record.id).await?;
    assert_eq!(
        result.steps[0].output_summary.as_deref(),
        Some("Recorded output")
    );
    assert_eq!(result.task_cards[0].outputs[0].rel_path, "src/a");
    assert_eq!(result.reviews[0].verdict, Some(ReviewVerdict::Pass));
    assert_eq!(result.decisions[0].context, "Fixture");
    let detail = to_value(db.session_detail(&session).await?)?;
    let orchestrated = &detail["turns"][0];
    assert_eq!(orchestrated["replyText"], "Controller report");
    assert_eq!(orchestrated["replySpanId"], summary);
    assert_eq!(orchestrated["orchestration"]["level"], "L2");
    assert_eq!(
        orchestrated["orchestration"]["pendingDecisionId"],
        "decision"
    );
    assert_eq!(orchestrated["spans"].as_array().ok_or("spans")?.len(), 2);
    assert_eq!(detail["turns"][1]["replyText"], "Direct reply");
    assert_eq!(detail["turns"][1]["spans"][0]["parserCaps"]["usage"], false);
    assert!(detail["turns"][1]["spans"][0]["usage"].is_null());
    assert_eq!(
        detail["turns"][1]["replySpanId"],
        detail["turns"][1]["spans"][0]["id"]
    );
    let read = |db: Storage, child_id: String, summary: String| async move {
        let events = db.list_tool_events_page(&child_id, None, 500).await?;
        let spans = db.usage_for(&[child_id.clone(), summary.clone()]).await?;
        let report = db.get_span(&summary).await?.ok_or("no summary span")?.view;
        assert!(report.parser_caps.usage && report.usage.is_none());
        assert_eq!(
            db.recompute_transcript_sha(&child_id).await?,
            hex::encode(sha)
        );
        Ok::<_, Box<dyn Error>>((to_value(events)?, to_value(spans)?))
    };
    let reloaded = read(db.clone(), child.id.clone(), summary.clone()).await?;
    assert_eq!(reloaded.0, to_value(live)?);
    assert_eq!(reloaded.1[&child.id]["tokensCached"], 5);
    assert_eq!(reloaded.1[&child.id]["tokensIn"], 0);
    drop(db);
    assert_eq!(read(fixture.open()?, child.id, summary).await?, reloaded);
    Ok(())
}

#[tokio::test]
async fn tool_event_cursor_is_stable_and_hides_only_migrated_usage() -> TestResult {
    let fixture = Fixture::new()?;
    fixture.sql()?.execute_batch(concat!(
        include_str!("../../crates/arr-kernel/migrations/0001_init.sql"),
        r#"
        PRAGMA user_version = 1;
        INSERT INTO projects(id,name,root_path,created_at) VALUES ('p','Project','root',0);
        INSERT INTO sessions(id,project_id,title,status,created_at,updated_at)
            VALUES ('s','p','Session','done',0,0);
        INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES ('t','s',1,'Prompt',0);
        INSERT INTO execution_spans(id,session_id,turn_id,role,provider,executable,model_alias,
            cli_model,effort,exec_node,runner,aliases_revision,state,queued_at)
            VALUES ('span','s','t','claude','anthropic','agy','alias','model','medium','node','local','v1','done',0);
        INSERT INTO tool_events(id,span_id,shape_type,title,usage_raw_json,occurred_at)
            VALUES ('legacy','span','tool','Usage','{"input":0,"cached":4}',3);
        INSERT INTO tool_events(id,span_id,shape_type,title,target,usage_raw_json,occurred_at)
            VALUES ('real','span','tool','Usage','tool target','{"input":0}',4);
        "#,
    ))?;
    let db = fixture.open()?;
    let first = db
        .append_tool_events(
            "span",
            vec![
                event(2, 9, Some("not JSON")),
                event(4, 10, Some(r#"{"resultSeq":5,"ok":"true"}"#)),
            ],
        )
        .await?;
    let page = db.list_tool_events_page("span", None, 1).await?;
    assert_eq!(page.items[0].id, first[0].id);
    assert!(page.items[0].ok.is_none() && page.items[0].call_id.is_none());
    assert!(page.truncated);
    let cursor = page.next_cursor.ok_or("no cursor")?;
    assert_eq!(
        String::from_utf8(STANDARD.decode(&cursor)?)?,
        format!("2:{}", first[0].id)
    );
    let extra = db
        .append_tool_events(
            "span",
            vec![
                event(4, 11, Some(r#"{"callId":"known","ok":true}"#)),
                event(5, 12, None),
            ],
        )
        .await?;
    let mut ids = vec![first[0].id.clone()];
    let mut cursor = Some(cursor);
    while let Some(after) = cursor {
        let page = db.list_tool_events_page("span", Some(&after), 1).await?;
        assert_eq!(page.items.len(), 1);
        let item = &page.items[0];
        assert!(!ids.contains(&item.id));
        if item.id == extra[0].id {
            assert_eq!(item.call_id.as_deref(), Some("known"));
            assert_eq!(item.ok, Some(true));
        } else {
            assert!(item.call_id.is_none() && item.ok.is_none());
        }
        ids.push(item.id.clone());
        assert_eq!(page.truncated, page.next_cursor.is_some());
        cursor = page.next_cursor;
    }
    let mut equal_time = vec![first[1].id.clone(), extra[0].id.clone(), "real".into()];
    equal_time.sort();
    let mut expected = vec![first[0].id.clone()];
    expected.extend(equal_time);
    expected.push(extra[1].id.clone());
    assert_eq!(ids, expected);
    assert_eq!(db.list_tool_events("span").await?.len(), 6);
    assert_eq!(
        db.usage_for(&["span".into()]).await?["span"].tokens_cached,
        Some(4)
    );
    db.upsert_usage(
        "span",
        SpanUsage {
            input: Some(10),
            output: Some(0),
            cached: None,
            source_seq: 13,
            occurred_at: 6,
        },
    )
    .await?;
    assert_eq!(
        db.usage_for(&["span".into()]).await?["span"].tokens_out,
        Some(0)
    );
    assert_eq!(
        db.list_tool_events_page("span", None, 500)
            .await?
            .items
            .len(),
        5
    );
    for limit in [0, 501, u32::MAX] {
        assert_eq!(
            err(db.list_tool_events_page("span", None, limit).await),
            ErrorCode::InvalidArgument
        );
    }
    assert_eq!(
        err(db.list_tool_events_page("span", Some("???"), 500).await),
        ErrorCode::InvalidArgument
    );
    assert_eq!(
        err(db.list_tool_events_page("unknown", None, 500).await),
        ErrorCode::NotFound
    );
    Ok(())
}

#[tokio::test]
async fn startup_recovery_is_atomic_and_idempotent() -> TestResult {
    let fixture = Fixture::new()?;
    let (db, session) = fixture.seed().await?;
    let paused = db.create_run(run(&session)).await?.view;
    let other = db.create_session("p", "Other".into()).await?;
    let active = db.create_run(run(&other.id)).await?.view;
    let span = db
        .create_span(span(
            &paused.turn_id,
            "remote",
            RunnerKind::from("test-remote"),
            false,
        ))
        .await?
        .view;
    db.mark_span_running(&span.id, None).await?;
    db.set_span_remote(&span.id, "remote-123", Some("running"))
        .await?;
    db.apply_transition(
        &paused.id,
        0,
        awaiting(OrchestrationState::Execution),
        vec![],
        vec![],
        vec![decision("old-card")],
        vec![],
    )
    .await?;
    drop(db);

    fixture.sql()?.execute_batch(
        "CREATE TRIGGER reject_restart BEFORE INSERT ON decisions WHEN NEW.kind = 'app_restarted'
         BEGIN SELECT RAISE(ABORT, 'test rollback'); END;",
    )?;
    assert_eq!(err(fixture.open()), ErrorCode::DbError);
    let sql = fixture.sql()?;
    let prior: (String, String, String) = sql.query_row(
        "SELECT (SELECT state FROM execution_spans WHERE id = ?1),
                (SELECT state FROM decisions WHERE id = 'old-card'),
                (SELECT state FROM orchestration_runs WHERE id = ?2)",
        [&span.id, &active.id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    assert_eq!(
        prior,
        ("running".into(), "pending".into(), "planning".into())
    );
    sql.execute_batch("DROP TRIGGER reject_restart;")?;
    drop(sql);

    let db = fixture.open()?;
    let reloaded = db.get_run_view(&paused.id).await?;
    assert_eq!(reloaded.state, OrchestrationState::AwaitingDecision);
    assert_eq!(reloaded.resume_state, Some(OrchestrationState::Execution));
    assert_eq!(reloaded.rev, 2);
    assert_eq!(reloaded.decisions.len(), 2);
    let old = reloaded
        .decisions
        .iter()
        .find(|d| d.id == "old-card")
        .ok_or("old card missing")?;
    assert_eq!(old.state, DecisionState::Superseded);
    assert_eq!(old.rev, 1);
    let pending = reloaded
        .decisions
        .iter()
        .find(|d| d.state == DecisionState::Pending)
        .ok_or("recovery card missing")?;
    assert_eq!(pending.kind, DecisionKind::AppRestarted);
    assert!(pending.context.contains("remote-123"));
    assert_eq!(pending.options[0].choice, DecisionChoiceKind::Resume);
    assert!(pending.options[0].requires_confirm);
    assert_eq!(
        db.get_run_view(&active.id).await?.resume_state,
        Some(OrchestrationState::Planning)
    );
    let detail = to_value(db.session_detail(&session).await?)?;
    assert_eq!(
        detail["turns"][0]["orchestration"]["pendingDecisionId"],
        pending.id
    );
    let interrupted = db.get_span(&span.id).await?.ok_or("span missing")?.view;
    assert_eq!(interrupted.state, SpanState::Interrupted);
    assert_eq!(interrupted.error_code.as_deref(), Some("APP_RESTARTED"));
    assert_eq!(interrupted.remote_job_id.as_deref(), Some("remote-123"));
    assert_eq!(interrupted.remote_state.as_deref(), Some("unknown"));
    let active_view = to_value(db.get_run_view(&active.id).await?)?;
    drop(db);

    let db = fixture.open()?;
    assert_eq!(
        to_value(db.get_run_view(&paused.id).await?)?,
        to_value(reloaded)?
    );
    assert_eq!(to_value(db.get_run_view(&active.id).await?)?, active_view);
    assert_eq!(
        to_value(db.get_span(&span.id).await?.ok_or("span missing")?.view)?,
        to_value(interrupted)?
    );
    Ok(())
}

#[tokio::test]
async fn settings_merge_top_level_patches_and_persist() -> TestResult {
    let fixture = Fixture::new()?;
    let db = fixture.open()?;
    let initial = to_value(db.settings_get().await?)?;
    assert_eq!(initial["review"]["r3Limit"], 2);
    assert_eq!(initial["routeMode"], "auto");
    assert_eq!(initial["routePins"], json!({}));
    let config = json!({"master":false,"r1":true,"r2":false,"r3":true,"r3Limit":1});
    let pins = json!({"claude":{"alias":"pinned","effort":null,"node":"remote"}});
    let a = serde_json::from_value::<SettingsUpdateReq>(json!({"review":config}))?;
    let b = serde_json::from_value::<SettingsUpdateReq>(
        json!({"routeMode":"manual","routePins":pins}),
    )?;
    let (a, b) = tokio::join!(db.settings_update(a), db.settings_update(b));
    a?;
    b?;
    let merged = to_value(db.settings_get().await?)?;
    assert_eq!(merged["review"], config);
    assert_eq!(merged["routePins"], pins);
    assert_eq!(merged["routeMode"], "manual");
    assert_eq!(merged["theme"], initial["theme"]);
    drop(db);
    let db = fixture.open()?;
    assert_eq!(to_value(db.settings_get().await?)?, merged);
    let clear = serde_json::from_value::<SettingsUpdateReq>(json!({"routePins":{}}))?;
    let updated = to_value(db.settings_update(clear).await?)?;
    assert_eq!(updated["routePins"], json!({}));
    assert_eq!(updated["review"], config);
    Ok(())
}

#[tokio::test]
async fn board_scope_reads_orchestration_and_direct_groups() -> TestResult {
    let fixture = Fixture::new()?;
    let (db, session) = fixture.seed().await?;
    let t = db.append_turn(&session, "Direct".into(), vec![]).await?;
    let direct = db
        .create_span(span(&t.id, "plain", RunnerKind::Local, false))
        .await?
        .view;
    let r = db.create_run(run(&session)).await?.view;
    let child = db
        .create_span(span(&r.turn_id, "agy", RunnerKind::Local, true))
        .await?
        .view;
    db.apply_transition(
        &r.id,
        0,
        awaiting(OrchestrationState::Execution),
        vec![step("step", "card", &child.id)],
        vec![card("card")],
        vec![decision("waiting")],
        vec![],
    )
    .await?;
    db.upsert_usage(
        &child.id,
        SpanUsage {
            input: Some(1),
            output: None,
            cached: None,
            source_seq: 1,
            occurred_at: 0,
        },
    )
    .await?;
    let scope = BoardScope {
        project_id: Some("p".into()),
        session_id: Some(session.clone()),
        since: None,
        limit: 20,
        only_waiting: false,
    };
    let rows = db.board_rows(scope.clone()).await?;
    assert_eq!(rows.groups.len(), 2);
    assert_eq!(rows.runs.len(), 1);
    assert_eq!(rows.runs[0].view.id, r.id);
    assert_eq!(rows.steps[0].run_id, r.id);
    assert_eq!(rows.decisions[0].view.id, "waiting");
    assert_eq!(rows.spans.len(), 2);
    assert_eq!(rows.usage[&child.id].tokens_in, Some(1));
    assert_eq!(rows.tool_event_rollups[&direct.id].total, 0);
    let rows = db
        .board_rows(BoardScope {
            limit: 1,
            ..scope.clone()
        })
        .await?;
    assert_eq!(rows.groups.len(), 1);
    assert_eq!(rows.truncated_groups, 1);
    let rows = db
        .board_rows(BoardScope {
            only_waiting: true,
            ..scope.clone()
        })
        .await?;
    assert_eq!(rows.groups[0].run_id.as_deref(), Some(r.id.as_str()));
    assert_eq!(rows.spans.len(), 1);
    assert_eq!(rows.spans[0].view.id, child.id);
    for scope in [
        BoardScope {
            since: Some(i64::MAX),
            ..scope.clone()
        },
        BoardScope {
            session_id: Some("unknown".into()),
            ..scope.clone()
        },
        BoardScope {
            project_id: Some("unknown".into()),
            ..scope.clone()
        },
    ] {
        assert!(db.board_rows(scope).await?.groups.is_empty());
    }
    assert_eq!(
        err(db.board_rows(BoardScope { limit: 21, ..scope }).await),
        ErrorCode::InvalidArgument
    );
    Ok(())
}

#[tokio::test]
async fn board_rows_benchmark() -> TestResult {
    let fixture = Fixture::new()?;
    let (db, session) = fixture.seed().await?;
    let t = db.append_turn(&session, "Direct".into(), vec![]).await?;
    let id = db
        .create_span(span(&t.id, "agy", RunnerKind::Local, true))
        .await?
        .view
        .id;
    let sql = fixture.sql()?;
    sql.execute(
        "WITH RECURSIVE source(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM source WHERE i < 100000)
         INSERT INTO tool_events(id,span_id,shape_type,title,source_seq,occurred_at)
         SELECT printf('event-%06d',i),?1,CASE i%2 WHEN 0 THEN 'tool' ELSE 'file' END,
                'Fixture',i,i FROM source", [&id],
    )?;
    sql.execute(
        "INSERT INTO span_usage(span_id,occurred_at,origin,legacy_tool_event_id)
         VALUES (?1,100000,'m1_tool_event','event-100000')",
        [&id],
    )?;
    drop(sql);
    let scope = BoardScope {
        project_id: Some("p".into()),
        session_id: Some(session),
        since: None,
        limit: 20,
        only_waiting: false,
    };
    let rows = db.board_rows(scope.clone()).await?;
    assert_eq!(rows.tool_event_rollups[&id].total, 99_999);
    assert_eq!(rows.tool_event_rollups[&id].file, 50_000);
    assert_eq!(rows.tool_event_rollups[&id].tool, 49_999);
    assert_eq!(rows.events_page[&id].len(), BOARD_SPAN_EVENT_LIMIT as usize);
    assert_eq!(rows.events_page[&id][0].id, "event-000001");
    let mut elapsed = Vec::new();
    for _ in 0..7 {
        let start = Instant::now();
        let rows = db.board_rows(scope.clone()).await?;
        elapsed.push(start.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(rows.tool_event_rollups[&id].total, 99_999);
    }
    elapsed.sort_by(f64::total_cmp);
    let median = elapsed[3];
    let profile = if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    };
    println!("board_rows {profile}, 100000 stored rows, 7 warm queries: p50={median:.2} ms, samples={elapsed:.2?} ms");
    let budget_ms = if cfg!(debug_assertions) { 1000.0 } else { 30.0 };
    assert!(
        median < budget_ms,
        "{profile} p50 {median:.2} ms exceeded {budget_ms} ms"
    );
    Ok(())
}
