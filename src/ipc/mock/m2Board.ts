import {
  isActiveSpanState, isTerminalOrchestrationState,
  type BoardLane, type BoardSnapshotReq, type ConcurrencySeries, type OrchestrationRunView,
  type WireSpanView, type WorkBoardSnapshot, type WorkGroup,
} from '../types';
import { T0, type MockState } from './fixtures';

function concurrency(spans: WireSpanView[], now: number): ConcurrencySeries {
  const deltas = new Map<number, number>();
  let excludedUnrecorded = 0;
  for (const span of spans) {
    const from = span.startedAt;
    const to = span.endedAt ?? (isActiveSpanState(span.state) ? now : null);
    if (from === null || to === null || to < from) {
      excludedUnrecorded += 1;
      continue;
    }
    if (from === to) continue;
    deltas.set(from, (deltas.get(from) ?? 0) + 1);
    deltas.set(to, (deltas.get(to) ?? 0) - 1);
  }
  const points: ConcurrencySeries['points'] = [];
  let level = 0;
  let peak = 0;
  let serialMs = 0;
  let parallelMs = 0;
  let previous = 0;
  for (const [t, delta] of [...deltas].sort(([a], [b]) => a - b)) {
    if (delta === 0) continue;
    if (level === 1) serialMs += t - previous;
    if (level > 1) parallelMs += t - previous;
    level += delta;
    peak = Math.max(peak, level);
    points.push({ t, level });
    previous = t;
  }
  return { points, peak, serialMs, parallelMs, excludedUnrecorded };
}

function laneState(span: WireSpanView): BoardLane['state'] {
  if (span.state === 'waiting_user') return 'wait';
  if (span.state === 'running') return 'run';
  if (span.state === 'queued') return 'queue';
  return span.state === 'done' ? 'done' : 'err';
}

function lanesFor(state: MockState, spans: WireSpanView[], run?: OrchestrationRunView): BoardLane[] {
  const lanes = new Map<string, BoardLane>();
  for (const span of spans) {
    const key = [span.role, span.modelAlias, span.cliModel, span.effort, span.execNode, span.runner].join(':');
    const lane: BoardLane = lanes.get(key) ?? {
      key, role: span.role, alias: span.modelAlias, cliModel: span.cliModel, effort: span.effort,
      node: span.execNode, runner: span.runner, state: laneState(span), segments: [], events: [], eventsTruncated: 0,
      counts: { file: null, mcp: null, skill: null, tool: 0, approval: 0, subtask: 0 },
    };
    if (lane.state !== 'wait' && (isActiveSpanState(span.state) || lane.state === 'done' || lane.state === 'err')) {
      lane.state = laneState(span);
    }
    for (const shape of ['file', 'mcp', 'skill'] as const) {
      if (span.parserCaps[shape]) lane.counts[shape] ??= 0;
    }
    lane.segments.push({
      spanId: span.id, state: span.state, queuedAt: span.queuedAt, dispatchedAt: span.dispatchedAt,
      startedAt: span.startedAt, endedAt: span.endedAt, stepKind: span.step?.kind ?? null,
      caption: span.step?.taskCardKey ?? span.step?.kind ?? span.modelAlias,
    });
    for (const event of state.toolEvents.get(span.id) ?? []) {
      lane.events.push({
        id: event.id, shape: event.shape, origin: 'parser', title: event.title, target: event.target,
        node: span.execNode, durationMs: event.durationMs, tokensIn: event.tokensIn, tokensOut: event.tokensOut,
        occurredAt: event.occurredAt, spanId: span.id, sourceSeq: event.sourceSeq, decisionId: null, detail: event.detail ?? null,
      });
      lane.counts[event.shape] = (lane.counts[event.shape] ?? 0) + 1;
    }
    lanes.set(key, lane);
  }
  if (run?.decisions.length) {
    lanes.set('dispatcher', {
      key: 'dispatcher', role: 'dispatcher', alias: null, cliModel: null, effort: null, node: null, runner: null,
      state: run.state === 'awaiting_decision' ? 'wait' : 'done', segments: [], eventsTruncated: 0,
      counts: { file: null, skill: null, mcp: null, tool: null, subtask: 0, approval: run.decisions.length },
      events: run.decisions.map((decision) => ({
        id: decision.id, shape: 'approval', origin: 'orchestrator', title: decision.title, target: null,
        node: null, durationMs: null, tokensIn: null, tokensOut: null, occurredAt: decision.createdAt,
        spanId: decision.anchorSpanId, sourceSeq: null, decisionId: decision.id, detail: decision.context,
      })),
    });
  }
  return [...lanes.values()];
}

export function mockBoardSnapshot(state: MockState, req: BoardSnapshotReq, now = T0): WorkBoardSnapshot {
  const candidates: { group: WorkGroup; spans: WireSpanView[]; latest: number; active: boolean }[] = [];
  for (const session of state.sessions) {
    if (req.projectId !== undefined && req.projectId !== session.projectId) continue;
    if (req.sessionId !== undefined && req.sessionId !== session.id) continue;
    if (state.archivedSessions.has(session.id)) continue;
    const turns = state.turns.get(session.id) ?? [];
    const append = (spans: WireSpanView[], run?: OrchestrationRunView): void => {
      const active = run ? !isTerminalOrchestrationState(run.state) : spans.some(({ state }) => isActiveSpanState(state));
      const from = run?.createdAt ?? Math.min(...spans.map(({ queuedAt }) => queuedAt));
      const latest = Math.max(run?.updatedAt ?? from, ...spans.map((span) => span.endedAt ?? span.startedAt ?? span.queuedAt));
      const to = active ? now : latest;
      if (req.since !== undefined && to < req.since) return;
      const waitingCount = (run?.decisions.filter(({ state }) => state === 'pending').length ?? 0)
        + spans.filter(({ state }) => state === 'waiting_user').length;
      if (req.onlyWaiting && waitingCount === 0) return;
      const series = concurrency(spans, now);
      candidates.push({ spans, latest, active, group: {
        key: run?.id ?? session.id, projectId: session.projectId, sessionId: session.id, runId: run?.id ?? null,
        title: session.title, state: run?.state ?? spans.at(-1)!.state,
        pattern: series.peak === 0 ? 'idle' : series.peak === 1 ? 'serial' : series.serialMs > 0 ? 'mixed' : 'parallel',
        waitingCount, from, to, concurrency: series, lanes: lanesFor(state, spans, run),
        dispatches: spans.filter((span) => span.dispatchedAt !== null || run !== undefined).map((span) => ({
          fromSpanId: span.parentSpanId, toSpanId: span.id, at: span.dispatchedAt,
          kind: span.step?.kind === 'proposal' ? 'fanout' : span.parentSpanId !== null ? 'relay' : 'single',
          label: span.step?.kind ?? span.modelAlias,
        })),
      } });
    };
    const direct = turns.filter((turn) => !turn.orchestration).flatMap(({ spans }) => spans);
    if (direct.length) append(direct);
    for (const turn of turns) {
      const run = turn.orchestration && state.orchestrationRuns.get(turn.orchestration.runId);
      if (run) append(turn.spans, run);
    }
  }
  candidates.sort((a, b) => b.latest - a.latest || b.group.from - a.group.from);
  const selected = candidates.slice(0, req.limit);
  const groups = selected.map(({ group }) => group);
  return {
    generatedAt: now, groups, waitingCount: groups.reduce((total, group) => total + group.waitingCount, 0),
    runningSessions: new Set(selected.filter(({ active }) => active).map(({ group }) => group.sessionId)).size,
    sessionConcurrency: concurrency(selected.flatMap(({ spans }) => spans), now),
    truncatedGroups: candidates.length - selected.length,
  };
}
