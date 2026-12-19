use std::collections::{HashMap, HashSet};

use serde_json::json;

use crate::{
    clock::now_utc_ms,
    error::AppError,
    ipc::dto::{
        BoardEvent, BoardEventOrigin, BoardLane, BoardLaneRole, BoardLaneState, BoardSnapshotReq,
        ConcurrencySeries, DecisionState, DecisionView, DispatchEdge, DispatchKind, GroupPattern,
        LaneSegment, OrchestrationRunView, OrchestrationState, ReviewGate, ReviewVerdict,
        ShapeCounts, ShapeType, SpanState, SpanView, StepKind, StepPoint, StepView,
        WorkBoardSnapshot, WorkGroup, WorkGroupState,
    },
    runner::contract::ParserCapabilities,
    storage::{
        repo::board::{BoardGroupRow, BoardRows, ToolEventRollup, BOARD_SPAN_EVENT_LIMIT},
        Storage,
    },
};

type Interval = (i64, i64);

#[derive(Clone, Copy, Debug)]
pub struct SpanTimes {
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub active: bool,
}

impl From<&SpanView> for SpanTimes {
    fn from(span: &SpanView) -> Self {
        Self {
            started_at: span.started_at,
            ended_at: span.ended_at,
            active: is_active(span.state),
        }
    }
}

impl SpanTimes {
    // Err means an unrecorded or invalid interval; None means no occupied time.
    fn interval(self, now: i64) -> Result<Option<Interval>, ()> {
        let Some(start) = self.started_at else {
            return if self.active { Ok(None) } else { Err(()) };
        };
        let end = self.ended_at.or(self.active.then_some(now)).ok_or(())?;
        if end < start {
            return Err(());
        }
        Ok((start < end).then_some((start, end)))
    }
}

pub fn concurrency(spans: &[SpanTimes], now: i64) -> ConcurrencySeries {
    let (intervals, excluded) = occupied(spans.iter().copied(), now);
    sweep(intervals, excluded)
}

pub fn group_pattern(series: &ConcurrencySeries) -> GroupPattern {
    match series.peak {
        0 => GroupPattern::Idle,
        1 => GroupPattern::Serial,
        _ if series.serial_ms == 0 => GroupPattern::Parallel,
        _ => GroupPattern::Mixed,
    }
}

fn occupied(spans: impl Iterator<Item = SpanTimes>, now: i64) -> (Vec<Interval>, u32) {
    let mut intervals = Vec::new();
    let mut excluded = 0;
    for span in spans {
        match span.interval(now) {
            Ok(Some(interval)) => intervals.push(interval),
            Ok(None) => {}
            Err(()) => excluded += 1,
        }
    }
    (intervals, excluded)
}

fn sweep(intervals: Vec<Interval>, excluded_unrecorded: u32) -> ConcurrencySeries {
    let mut edges = Vec::with_capacity(intervals.len() * 2);
    for (start, end) in intervals {
        edges.extend([(start, 1i8), (end, -1)]);
    }
    edges.sort_unstable(); // End edges sort before start edges at the same time.
    let mut series = ConcurrencySeries {
        points: Vec::new(),
        peak: 0,
        serial_ms: 0,
        parallel_ms: 0,
        excluded_unrecorded,
    };

    let mut level = 0;
    for edges_at_t in edges.chunk_by(|a, b| a.0 == b.0) {
        let t = edges_at_t[0].0;
        for &(_, delta) in edges_at_t {
            if delta < 0 {
                level -= 1;
            } else {
                level += 1;
            }
        }
        if let Some(prev) = series.points.last() {
            if prev.level == level {
                continue;
            }
            match prev.level {
                0 => {}
                1 => series.serial_ms += t.abs_diff(prev.t),
                _ => series.parallel_ms += t.abs_diff(prev.t),
            }
        }
        series.peak = series.peak.max(level);
        series.points.push(StepPoint { t, level });
    }
    series
}

fn union(mut intervals: Vec<Interval>) -> Vec<Interval> {
    intervals.sort_unstable();
    let mut merged: Vec<Interval> = Vec::new();
    for (start, end) in intervals {
        match merged.last_mut() {
            Some(last) if start <= last.1 => last.1 = last.1.max(end),
            _ => merged.push((start, end)),
        }
    }
    merged
}

pub async fn snapshot(
    storage: &Storage,
    req: BoardSnapshotReq,
) -> Result<WorkBoardSnapshot, AppError> {
    let (rows, review_data) = storage.board_snapshot_rows(req).await?;
    Ok(assemble(rows, review_data, now_utc_ms()))
}

pub(crate) fn assemble(
    rows: BoardRows,
    mut review_data: HashMap<String, OrchestrationRunView>,
    now: i64,
) -> WorkBoardSnapshot {
    let BoardRows {
        groups,
        truncated_groups,
        runs,
        steps,
        spans,
        mut tool_event_rollups,
        mut events_page,
        decisions,
        usage: _, // Span-level usage cannot be attributed to individual tools.
    } = rows;
    let mut runs_by_id: HashMap<_, _> = runs
        .into_iter()
        .map(|r| (r.view.id.clone(), r.view))
        .collect();
    let run_by_turn: HashMap<_, _> = runs_by_id
        .values()
        .map(|r| (r.turn_id.as_str(), r.id.as_str()))
        .collect();
    let mut grouped_spans = HashMap::<_, Vec<_>>::new();
    for span in spans {
        let span = span.view;
        let run_id = run_by_turn
            .get(span.turn_id.as_str())
            .map(|id| (*id).to_owned());
        grouped_spans
            .entry((span.session_id.clone(), run_id))
            .or_default()
            .push(span);
    }
    let mut grouped_steps = HashMap::<_, Vec<_>>::new();
    for step in steps {
        grouped_steps
            .entry(step.run_id)
            .or_default()
            .push(step.view);
    }
    let mut grouped_decisions = HashMap::<_, Vec<_>>::new();
    for decision in decisions {
        grouped_decisions
            .entry(decision.run_id)
            .or_default()
            .push(decision.view);
    }

    let mut result = Vec::with_capacity(groups.len());
    let mut session_intervals = HashMap::<String, Vec<Interval>>::new();
    let mut running_sessions = HashSet::new();
    let mut excluded = 0;
    for group in groups {
        let spans = grouped_spans
            .remove(&(group.session_id.clone(), group.run_id.clone()))
            .unwrap_or_default();
        let (intervals, missed) = occupied(spans.iter().map(SpanTimes::from), now);
        excluded += missed;
        session_intervals
            .entry(group.session_id.clone())
            .or_default()
            .extend(intervals.iter().copied());
        if spans.iter().any(|span| span.state == SpanState::Running) {
            running_sessions.insert(group.session_id.clone());
        }

        let mut lanes = Vec::with_capacity(spans.len() + usize::from(group.run_id.is_some()));
        let mut decision_views = Vec::new();
        let mut round_limits = HashMap::new();
        let mut verifying_spans = HashSet::new();
        let mut synthesized = HashMap::<Option<String>, Vec<BoardEvent>>::new();
        let run = group.run_id.as_ref().and_then(|id| runs_by_id.remove(id));
        if let Some(run) = &run {
            decision_views = grouped_decisions.remove(&run.id).unwrap_or_default();
            let span_ids: HashSet<_> = spans.iter().map(|s| s.id.as_str()).collect();
            for decision in &decision_views {
                let anchor = decision
                    .anchor_span_id
                    .as_deref()
                    .filter(|id| span_ids.contains(id));
                synthesized
                    .entry(anchor.map(str::to_owned))
                    .or_default()
                    .push(decision_event(decision, anchor));
            }
            if let Some(details) = review_data.remove(&run.id) {
                for card in &details.task_cards {
                    if card.exec_state.project(card.verify_state)
                        == crate::ipc::dto::CardExecState::Verifying
                    {
                        running_sessions.insert(group.session_id.clone());
                        let anchor = scoped_card_span(&details.steps, &card.id)
                            .filter(|id| span_ids.contains(id.as_str()));
                        verifying_spans.extend(anchor.iter().cloned());
                        let mut event = orchestrator_event(
                            format!("verifying:{}", card.id),
                            ShapeType::Subtask,
                            "Verifying".into(),
                            card.updated_at,
                        );
                        event.target = Some(card.card_key.clone());
                        event.span_id = anchor.clone();
                        synthesized.entry(anchor).or_default().push(event);
                    }
                    round_limits.insert(
                        card.card_key.clone(),
                        u32::from(card.r3_limit as u8) + card.r3_extra_rounds,
                    );
                }
                let scoped_steps = grouped_steps.remove(&run.id).unwrap_or_default();
                add_r2_events(details, &scoped_steps, &span_ids, &mut synthesized);
            }
            let mut events = synthesized.remove(&None).unwrap_or_default();
            if let Some(event) = triage_event(run) {
                events.push(event);
            }
            lanes.push(dispatcher_lane(run, events, now));
        }

        let mut anchored_pending = HashSet::new();
        for decision in &decision_views {
            if decision.state == DecisionState::Pending {
                if let Some(id) = decision.anchor_span_id.as_deref() {
                    anchored_pending.insert(id);
                }
            }
        }
        let waiting_count = count_u32(
            (decision_views
                .iter()
                .filter(|d| d.state == DecisionState::Pending)
                .count()
                + spans
                    .iter()
                    .filter(|s| {
                        s.state == SpanState::WaitingUser
                            && !anchored_pending.contains(s.id.as_str())
                    })
                    .count()) as u64,
        );

        let captions: Vec<_> = spans
            .iter()
            .map(|span| {
                if verifying_spans.contains(&span.id) {
                    return "Verifying".into();
                }
                let limit = span
                    .step
                    .as_ref()
                    .and_then(|step| step.task_card_key.as_ref())
                    .and_then(|key| round_limits.get(key))
                    .copied();
                step_caption(span, run.is_some(), limit)
            })
            .collect();
        for (span, caption) in spans.iter().zip(&captions) {
            let parser_events = events_page
                .remove(&span.id)
                .unwrap_or_default()
                .into_iter()
                // Approval is an orchestrator decision, never a parser observation.
                .filter(|record| record.event.shape_type != ShapeType::Approval)
                .map(|record| {
                    let event = record.event;
                    BoardEvent {
                        id: record.id,
                        shape: event.shape_type,
                        origin: BoardEventOrigin::Parser,
                        title: event.title,
                        target: event.target,
                        node: Some(span.exec_node.clone()),
                        duration_ms: event.duration_ms,
                        tokens_in: event.tokens_in,
                        tokens_out: event.tokens_out,
                        occurred_at: event.occurred_at,
                        span_id: Some(record.span_id),
                        source_seq: event.source_seq,
                        decision_id: None,
                        detail: event.detail_text,
                    }
                });
            let mut events = synthesized
                .remove(&Some(span.id.clone()))
                .unwrap_or_default();
            for event in &mut events {
                event.node = Some(span.exec_node.clone());
            }
            let rollup = tool_event_rollups.remove(&span.id).unwrap_or_default();
            let counts = shape_counts(span.parser_caps, &rollup, run.is_some(), &events);
            let total = (rollup.total - rollup.approval).saturating_add(events.len() as u64);
            events.extend(parser_events);
            let events_truncated = cap_events(&mut events, total);
            let mut lane = span_lane(span, caption, events, events_truncated, counts);
            if verifying_spans.contains(&span.id) {
                lane.state = BoardLaneState::Run;
            }
            lanes.push(lane);
        }
        let dispatches = dispatch_edges(&spans, &captions, run.is_some(), now);
        result.push(work_group(
            group,
            run.as_ref(),
            &spans,
            lanes,
            dispatches,
            sweep(intervals, missed),
            waiting_count,
        ));
    }

    WorkBoardSnapshot {
        generated_at: now,
        waiting_count: result.iter().fold(0u32, |total, group| {
            total.saturating_add(group.waiting_count)
        }),
        running_sessions: count_u32(running_sessions.len() as u64),
        session_concurrency: sweep(
            session_intervals.into_values().flat_map(union).collect(),
            excluded,
        ),
        truncated_groups: count_u32(truncated_groups),
        groups: result,
    }
}

fn work_group(
    group: BoardGroupRow,
    run: Option<&OrchestrationRunView>,
    spans: &[SpanView],
    lanes: Vec<BoardLane>,
    dispatches: Vec<DispatchEdge>,
    concurrency: ConcurrencySeries,
    waiting_count: u32,
) -> WorkGroup {
    let latest = spans.iter().max_by_key(|s| {
        let timestamp = [Some(s.queued_at), s.dispatched_at, s.started_at, s.ended_at]
            .into_iter()
            .flatten()
            .max();
        (timestamp, &s.id)
    });
    let span_state = [
        SpanState::Running,
        SpanState::WaitingUser,
        SpanState::Queued,
    ]
    .into_iter()
    .find(|state| spans.iter().any(|span| span.state == *state))
    .or_else(|| latest.map(|span| span.state))
    .unwrap_or(SpanState::Queued);
    let mut from = run.map_or(group.updated_at, |r| r.created_at);
    let mut to = group.updated_at;
    if let Some(point) = concurrency.points.last() {
        to = to.max(point.t);
    }
    for lane in &lanes {
        for segment in &lane.segments {
            for time in [
                Some(segment.queued_at),
                segment.dispatched_at,
                segment.started_at,
                segment.ended_at,
            ]
            .into_iter()
            .flatten()
            {
                from = from.min(time);
                to = to.max(time);
            }
        }
        for event in &lane.events {
            from = from.min(event.occurred_at);
            to = to.max(event.occurred_at);
        }
    }
    WorkGroup {
        key: group.run_id.as_ref().map_or_else(
            || format!("session:{}", group.session_id),
            |id| format!("run:{id}"),
        ),
        project_id: group.project_id,
        session_id: group.session_id,
        run_id: group.run_id,
        title: group.title,
        state: run.map_or(WorkGroupState::Span(span_state), |run| {
            WorkGroupState::Orchestration(run.state)
        }),
        pattern: group_pattern(&concurrency),
        waiting_count,
        from,
        to,
        concurrency,
        dispatches,
        lanes,
    }
}

fn is_active(state: SpanState) -> bool {
    matches!(
        state,
        SpanState::Queued | SpanState::Running | SpanState::WaitingUser
    )
}

fn count_u32(count: u64) -> u32 {
    u32::try_from(count).unwrap_or(u32::MAX)
}

fn cap_events(events: &mut Vec<BoardEvent>, total: u64) -> u32 {
    events.sort_unstable_by(|a, b| (a.occurred_at, &a.id).cmp(&(b.occurred_at, &b.id)));
    events.truncate(BOARD_SPAN_EVENT_LIMIT as usize);
    count_u32(total.saturating_sub(events.len() as u64))
}

fn shape_counts(
    caps: ParserCapabilities,
    rollup: &ToolEventRollup,
    orchestrated: bool,
    synthesized: &[BoardEvent],
) -> ShapeCounts {
    let count = |shape| synthesized.iter().filter(|e| e.shape == shape).count() as u64;
    ShapeCounts {
        file: caps.file.then(|| count_u32(rollup.file)),
        skill: caps.skill.then(|| count_u32(rollup.skill)),
        mcp: caps.mcp.then(|| count_u32(rollup.mcp)),
        tool: (caps.file || caps.mcp || caps.skill).then(|| count_u32(rollup.tool)),
        approval: orchestrated.then(|| count_u32(count(ShapeType::Approval))),
        subtask: orchestrated.then(|| count_u32(rollup.subtask + count(ShapeType::Subtask))),
    }
}

fn span_lane(
    span: &SpanView,
    caption: &str,
    events: Vec<BoardEvent>,
    events_truncated: u32,
    counts: ShapeCounts,
) -> BoardLane {
    BoardLane {
        key: span.id.clone(),
        role: crate::storage::lane::board(
            span.slot
                .unwrap_or_else(|| crate::storage::lane::slot(span.role)),
        ),
        alias: Some(span.model_alias.clone()),
        cli_model: Some(span.cli_model.clone()),
        effort: Some(span.effort),
        node: Some(span.exec_node.clone()),
        runner: Some(span.runner.clone()),
        state: lane_state(span.state),
        segments: vec![LaneSegment {
            span_id: span.id.clone(),
            state: span.state,
            queued_at: span.queued_at,
            dispatched_at: span.dispatched_at,
            started_at: span.started_at,
            ended_at: span.ended_at,
            step_kind: span.step.as_ref().map(|step| step.kind),
            caption: caption.into(),
        }],
        events,
        events_truncated,
        counts,
    }
}

fn lane_state(state: SpanState) -> BoardLaneState {
    match state {
        SpanState::Queued => BoardLaneState::Queue,
        SpanState::Running => BoardLaneState::Run,
        SpanState::WaitingUser => BoardLaneState::Wait,
        SpanState::Done => BoardLaneState::Done,
        SpanState::Failed | SpanState::Interrupted => BoardLaneState::Err,
    }
}

fn dispatcher_lane(run: &OrchestrationRunView, mut events: Vec<BoardEvent>, now: i64) -> BoardLane {
    let key = format!("dispatcher:{}", run.id);
    let state = match run.state {
        OrchestrationState::AwaitingDecision => SpanState::WaitingUser,
        OrchestrationState::Completed => SpanState::Done,
        OrchestrationState::Failed => SpanState::Failed,
        OrchestrationState::Cancelled => SpanState::Interrupted,
        _ => SpanState::Running,
    };
    let count = |shape| count_u32(events.iter().filter(|e| e.shape == shape).count() as u64);
    let counts = ShapeCounts {
        file: None,
        skill: None,
        mcp: None,
        tool: Some(count(ShapeType::Tool)),
        approval: Some(count(ShapeType::Approval)),
        subtask: Some(0),
    };
    let total = events.len() as u64;
    let events_truncated = cap_events(&mut events, total);
    BoardLane {
        key: key.clone(),
        role: BoardLaneRole::Dispatcher,
        alias: None,
        cli_model: None,
        effort: None,
        node: None,
        runner: None,
        state: lane_state(state),
        segments: vec![LaneSegment {
            span_id: key,
            state,
            queued_at: run.created_at,
            dispatched_at: None,
            started_at: Some(run.created_at),
            ended_at: Some(run.ended_at.unwrap_or(now)),
            step_kind: None,
            caption: "中控".into(),
        }],
        events,
        events_truncated,
        counts,
    }
}

fn orchestrator_event(id: String, shape: ShapeType, title: String, occurred_at: i64) -> BoardEvent {
    BoardEvent {
        id,
        shape,
        origin: BoardEventOrigin::Orchestrator,
        title,
        target: None,
        node: None,
        duration_ms: None,
        tokens_in: None,
        tokens_out: None,
        occurred_at,
        span_id: None,
        source_seq: None,
        decision_id: None,
        detail: None,
    }
}

fn triage_event(run: &OrchestrationRunView) -> Option<BoardEvent> {
    let triage = run.triage.as_ref()?;
    let mut event = orchestrator_event(
        format!("triage:{}", run.id),
        ShapeType::Tool,
        "任务分级".into(),
        run.created_at,
    );
    event.detail = Some(
        json!({
            "level": triage.level, "scoreX10": triage.score_x10, "reasons": triage.reasons,
        })
        .to_string(),
    );
    Some(event)
}

fn decision_event(decision: &DecisionView, anchor: Option<&str>) -> BoardEvent {
    let mut event = orchestrator_event(
        format!("decision:{}", decision.id),
        ShapeType::Approval,
        decision.title.clone(),
        decision.created_at,
    );
    event.span_id = anchor.map(str::to_owned);
    event.decision_id = Some(decision.id.clone());
    event.detail = Some(
        json!({
            "context": decision.context, "state": decision.state, "choice": decision.choice,
            "resolvedAt": decision.resolved_at, "note": decision.note,
        })
        .to_string(),
    );
    event
}

fn scoped_card_span(steps: &[StepView], card: &str) -> Option<String> {
    steps
        .iter()
        .rev()
        .find(|step| step.task_card_id.as_deref() == Some(card))
        .and_then(|step| step.span_id.clone())
}

fn add_r2_events(
    details: OrchestrationRunView,
    steps: &[StepView],
    span_ids: &HashSet<&str>,
    synthesized: &mut HashMap<Option<String>, Vec<BoardEvent>>,
) {
    let reviewers: HashMap<_, _> = steps
        .iter()
        .filter_map(|step| {
            let span_id = step.span_id.as_deref()?;
            (step.kind == StepKind::R2Review && span_ids.contains(span_id))
                .then_some((step.id.as_str(), span_id))
        })
        .collect();
    let mut latest = HashMap::new();
    for review in &details.reviews {
        if review.gate != ReviewGate::R2
            || !reviewers.contains_key(review.reviewer_step_id.as_str())
        {
            continue;
        }
        let (Some(card), Some(at), Some(verdict)) = (
            review.task_card_id.as_deref(),
            review.decided_at,
            review.verdict,
        ) else {
            continue;
        };
        let sort_key = (at, review.round, review.id.as_str());
        let current = latest.entry(card).or_insert((sort_key, review, verdict));
        if sort_key > current.0 {
            *current = (sort_key, review, verdict);
        }
    }
    for card in details.task_cards {
        let Some(((at, _, _), review, verdict)) = latest.get(card.id.as_str()) else {
            continue;
        };
        let Some(&span_id) = reviewers.get(review.reviewer_step_id.as_str()) else {
            continue;
        };
        let result = match verdict {
            ReviewVerdict::Pass => "通过",
            ReviewVerdict::ChangesRequested => "退回修订",
            ReviewVerdict::Blocking => "阻断",
            ReviewVerdict::Unparsed => "未能解析",
        };
        let mut event = orchestrator_event(
            format!("r2:{}", card.id),
            ShapeType::Subtask,
            format!("R2 逐卡结论 · {result}"),
            *at,
        );
        event.target = Some(card.card_key);
        event.span_id = Some(span_id.into());
        event.detail = card.r2_note;
        synthesized
            .entry(Some(span_id.into()))
            .or_default()
            .push(event);
    }
}

fn step_caption(span: &SpanView, orchestrated: bool, r3_limit: Option<u32>) -> String {
    let Some(step) = &span.step else {
        return if orchestrated {
            "执行步骤"
        } else {
            "单轮对话"
        }
        .into();
    };
    match step.kind {
        StepKind::TriageReview => "分诊复核".into(),
        StepKind::Proposal => "Planning 提案".into(),
        StepKind::R1Review => "R1 交叉审阅".into(),
        StepKind::Synthesis => "汇总任务卡".into(),
        StepKind::R2Review => "R2 逐卡审阅".into(),
        StepKind::CardRevision => "任务卡修订".into(),
        StepKind::Execution => step
            .task_card_key
            .as_ref()
            .map_or_else(|| "Codex 执行".into(), |key| format!("Codex {key}")),
        StepKind::R3Review => match r3_limit {
            Some(limit) => format!("R3 审阅 · 第 {}/{limit} 轮", step.round),
            None => format!("R3 审阅 · 第 {} 轮", step.round),
        },
        StepKind::Summary => "中控汇报".into(),
    }
}

fn dispatch_edges(
    spans: &[SpanView],
    captions: &[String],
    orchestrated: bool,
    now: i64,
) -> Vec<DispatchEdge> {
    let span_ids: HashSet<_> = spans.iter().map(|span| span.id.as_str()).collect();
    let parent = |span: &SpanView| {
        span.parent_span_id
            .as_deref()
            .filter(|id| *id != span.id && span_ids.contains(id))
            .map(str::to_owned)
    };
    let mut siblings = HashMap::<_, Vec<_>>::new();
    for (index, span) in spans.iter().enumerate() {
        siblings.entry(parent(span)).or_default().push(index);
    }
    let mut kinds = vec![DispatchKind::Single; spans.len()];
    for indices in siblings.values() {
        let mut intervals = Vec::new();
        let mut first_ends = [None, None];
        for &index in indices {
            let span = &spans[index];
            let times = SpanTimes::from(span);
            if let Ok(Some((start, end))) = times.interval(now) {
                intervals.push((start, end, index));
            }
            if let Some(end) = span
                .ended_at
                .filter(|end| span.started_at.is_some_and(|start| start <= *end))
            {
                let candidate = (end, index);
                if first_ends[0].is_none_or(|earliest| candidate < earliest) {
                    first_ends[1] = first_ends[0];
                    first_ends[0] = Some(candidate);
                } else if first_ends[1].is_none_or(|second| candidate < second) {
                    first_ends[1] = Some(candidate);
                }
            }
        }
        for &index in indices {
            if let Some(start) = spans[index].started_at {
                if first_ends
                    .iter()
                    .flatten()
                    .any(|&(end, sibling)| sibling != index && end <= start)
                {
                    kinds[index] = DispatchKind::Relay;
                }
            }
        }
        // Overlap with a prior interval needs only its greatest end; overlap
        // with a later interval needs only its nearest start.
        intervals.sort_unstable();
        let mut max_end = i64::MIN;
        for (i, &(start, end, index)) in intervals.iter().enumerate() {
            if start < max_end
                || intervals
                    .get(i + 1)
                    .is_some_and(|&(next_start, _, _)| next_start < end)
            {
                kinds[index] = DispatchKind::Fanout;
            }
            max_end = max_end.max(end);
        }
    }

    let mut edges: Vec<_> = spans
        .iter()
        .zip(kinds)
        .zip(captions)
        .map(|((span, kind), caption)| {
            let label = if !orchestrated {
                "派出 · 单轮对话".into()
            } else {
                match (kind, span.step.as_ref().map(|step| step.kind)) {
                    (DispatchKind::Fanout, Some(StepKind::Proposal)) => {
                        "派出 · 并行 Planning".into()
                    }
                    (DispatchKind::Fanout, _) => format!("派出 · 并行 {caption}"),
                    (DispatchKind::Relay, _) => format!("串行接力 · {caption}"),
                    (DispatchKind::Single, Some(StepKind::R3Review)) => caption.clone(),
                    (DispatchKind::Single, _) => format!("派出 · {caption}"),
                }
            };
            DispatchEdge {
                from_span_id: parent(span),
                to_span_id: span.id.clone(),
                at: span.dispatched_at,
                kind,
                label,
            }
        })
        .collect();
    edges.sort_unstable_by(|a, b| {
        (a.at.is_none(), a.at, &a.to_span_id).cmp(&(b.at.is_none(), b.at, &b.to_span_id))
    });
    edges
}
