import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBoardUrl } from '../../../state/board';
import { findSpan, resetChatStore, selectSpanToolEvents, useChatStore } from '../../../state/chat';
import { viewForStage } from '../../../state/url';
import { getBackend, ipc, resetIpcBackend } from '../../client';
import {
  defaultReviewConfig, type AgentEventPayload, type EventEnvelope, type MockStage, type OrchestrationRunView, type SpanToolEvent,
} from '../../types';
import { createMockBackend, type MockBackend } from '../index';
import { M2_MOCK_STAGES } from '../params';

const created: MockBackend[] = [];

function backend(stage: MockStage, latencyScale = 0): MockBackend {
  const mock = createMockBackend({ search: `?stage=${stage}`, latencyScale });
  created.push(mock);
  return mock;
}

/** 夹具中第一个已启用的外部传输 ID（远端任务的 span.runner），供中立 remote_* 命令使用。 */
function remoteTransportOf(mock: MockBackend): string {
  const runner = mock.state.aliases.runners.find(({ id, enabled }) => enabled && id !== 'local');
  expect(runner).toBeDefined();
  return runner!.id;
}

async function fixtureRun(mock: MockBackend): Promise<OrchestrationRunView> {
  const { turns } = await mock.invoke('session_detail', { sessionId: mock.devHints!.activeSessionId! });
  const ref = turns.at(-1)?.orchestration;
  expect(ref).not.toBeNull();
  return mock.invoke('orch_get', { runId: ref!.runId });
}

afterEach(() => {
  for (const mock of created.splice(0)) mock.dispose();
});

describe('M2 screenshot fixtures', () => {
  it.each(M2_MOCK_STAGES)('%s loads with the expected data and initial view', async (stage) => {
    const mock = backend(stage);
    expect(mock.devHints).toMatchObject({ stage, view: viewForStage(stage), warnings: [] });
    const settings = await mock.invoke('settings_get', undefined);
    const stageBoard = readBoardUrl(`?stage=${stage}`);
    expect(stageBoard.viewMode).toBe(stage === 'board-table' ? 'table' : 'timeline');
    expect(stageBoard.onlyWaiting).toBe(stage === 'board-only-wait');
    expect(settings).toMatchObject({ routeMode: 'auto', routePins: {} });
    expect(settings.review).toEqual({
      ...defaultReviewConfig(), master: stage !== 'orch-d4-off' && stage !== 'canvas-gates-off',
    });
    if (stage === 'empty-illustrations') {
      expect(await mock.invoke('project_list', undefined)).toEqual([]);
      expect(await mock.invoke('session_list', {})).toEqual([]);
      expect(await mock.invoke('board_snapshot', { limit: 20, onlyWaiting: false })).toMatchObject({ groups: [], waitingCount: 0 });
      return;
    }
    if (stage.startsWith('board-')) {
      const snapshot = await mock.invoke('board_snapshot', { limit: 20, onlyWaiting: stageBoard.onlyWaiting });
      expect(snapshot.waitingCount).toBe(2);
      expect(snapshot.groups.some(({ lanes }) => lanes.some(({ events }) =>
        events.some(({ shape, origin }) => shape === 'approval' && origin === 'orchestrator')))).toBe(true);
      expect(snapshot.groups.some(({ dispatches }) => dispatches.some(({ kind }) => kind === 'fanout'))).toBe(true);
      expect(snapshot.sessionConcurrency.peak).toBeGreaterThanOrEqual(2);
      expect(snapshot.groups.every(({ waitingCount }) => waitingCount > 0)).toBe(stageBoard.onlyWaiting);
      return;
    }

    const run = await fixtureRun(mock);
    switch (stage) {
      case 'orch-planning':
        expect(run.state).toBe('planning');
        expect(run.steps.filter(({ kind, state }) => kind === 'proposal' && state === 'running').map(({ role }) => role))
          .toEqual(['claude', 'gemini']);
        break;
      case 'orch-d4-off':
        expect(run.review.master).toBe(false);
        expect(run.steps.find(({ kind }) => kind === 'synthesis')?.outputSummary).toContain('独立提案');
        expect(run.decisions).toEqual([]);
        break;
      case 'orch-r2-returned':
        expect(run.taskCards[0]).toMatchObject({ stage: 'r2_result', r2Result: 'returned' });
        expect(run.decisions[0]).toMatchObject({ kind: 'd4_taskcard_dispute', state: 'pending' });
        break;
      case 'orch-r3-fuse':
        expect(run).toMatchObject({ state: 'awaiting_decision', decisions: [{ kind: 'r3_fuse', state: 'pending' }] });
        expect(run.taskCards[0]).toMatchObject({ attempts: 2, r3Limit: 2, execState: 'fused' });
        expect(run.reviews.filter(({ gate }) => gate === 'r3').map(({ round }) => round)).toEqual([1, 2]);
        break;
      case 'orch-done': {
        const detail = await mock.invoke('session_detail', { sessionId: run.sessionId });
        const turn = detail.turns.at(-1)!;
        expect(run.state).toBe('completed');
        expect(turn.replySpanId).toBe(run.summarySpanId);
        expect(turn.replyText).toContain('中控汇报');
        expect(turn.spans.filter(({ id }) => id !== run.summarySpanId).length).toBeGreaterThan(1);
        break;
      }
      case 'canvas-live':
        expect(run.state).toBe('execution');
        expect(run.steps).toContainEqual(expect.objectContaining({ kind: 'execution', state: 'running' }));
        expect(run.reviews.map(({ gate }) => gate)).toEqual(['r1', 'r2']);
        break;
      case 'canvas-gates-off':
        expect(run.state).toBe('execution');
        expect(run.reviews).toEqual([]);
        expect(run.steps.filter(({ state }) => state === 'skipped').map(({ kind }) => kind)).toEqual(['r1_review', 'r2_review', 'r3_review']);
        break;
      default:
        throw new Error(`Unverified M2 stage: ${stage}`);
    }
  });
});

describe('M2 mock command round trips', () => {
  it('stores review and route settings; preview is side-effect free; start snapshots review and cancel emits the next revision', async () => {
    const mock = backend('chat', 0.1);
    const prompt = { sessionId: 's-mock-1', prompt: 'Verify the IPC contract', refs: ['README.md'] };
    const review = { ...defaultReviewConfig(), r2: false };
    const pins = { codex: { alias: null, effort: 'high', node: null } } as const;
    expect(await mock.invoke('settings_update', { review, routeMode: 'manual', routePins: pins }))
      .toMatchObject({ review, routeMode: 'manual', routePins: pins });
    const preview = await mock.invoke('orch_triage_preview', prompt);
    expect(preview.triage).toMatchObject({ llmReviewed: false, llmSpanId: null });
    expect(preview.route).toContainEqual(expect.objectContaining({ role: 'codex', source: 'pin', effort: 'high' }));
    expect(mock.state.orchestrationRuns.size).toBe(0);
    const events: unknown[] = [];
    await mock.listen('orch:run', (event) => events.push(event));
    const request = { ...prompt, mode: 'auto', pins: {}, execution: 'plan_only' } as const;
    const { runId, turnId } = await mock.invoke('orch_start', request);
    expect(await mock.invoke('orch_get', { runId })).toMatchObject({ turnId, review, state: 'planning' });
    await expect(mock.invoke('orch_start', request)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await mock.invoke('settings_update', { review: defaultReviewConfig() });
    await mock.invoke('orch_cancel', { runId });
    expect(await mock.invoke('orch_get', { runId })).toMatchObject({ state: 'cancelled', rev: 2, review });
    expect(events).toEqual([
      expect.objectContaining({ v: 1, data: expect.objectContaining({ id: runId, rev: 1 }) }),
      expect.objectContaining({ v: 1, data: expect.objectContaining({ id: runId, rev: 2 }) }),
    ]);
  });

  it('checks decision revision and records the authorization of a third R3 round', async () => {
    const mock = backend('orch-r3-fuse');
    const run = await fixtureRun(mock);
    const decision = run.decisions[0];
    const req = { requestId: 'r3-authorize', runId: run.id, decisionId: decision.id, choice: 'authorize_extra_round' } as const;
    await expect(mock.invoke('orch_decide', { ...req, rev: decision.rev - 1 })).rejects.toMatchObject({ code: 'DECISION_STALE' });
    const next = await mock.invoke('orch_decide', { ...req, rev: decision.rev });
    expect(next.rev).toBe(run.rev + 1);
    expect(next.taskCards[0]).toMatchObject({ attempts: 3, r3ExtraRounds: 1 });
    expect(next.reviews.at(-1)).toMatchObject({ gate: 'r3', round: 3, authorizedByDecisionId: decision.id });
    await expect(mock.invoke('orch_decide', { ...req, rev: decision.rev })).resolves.toEqual(next);
    await expect(mock.invoke('orch_decide', { ...req, requestId: 'new', rev: decision.rev })).rejects.toMatchObject({ code: 'DECISION_STALE' });
  });

  it('pages tool history by (occurredAt, id) and rejects malformed bounds', async () => {
    const mock = backend('orch-done');
    const run = await fixtureRun(mock);
    const spanId = run.steps.find(({ kind }) => kind === 'execution')!.spanId!;
    const item = mock.state.toolEvents.get(spanId)![0];
    const other = { ...item, id: `${item.id}-2`, sourceSeq: null } satisfies SpanToolEvent;
    mock.state.toolEvents.set(spanId, [other, item]);
    const page = await mock.invoke('span_tool_events', { spanId, limit: 1 });
    expect(page).toMatchObject({ items: [item], truncated: true });
    const next = await mock.invoke('span_tool_events', { spanId, limit: 500, cursor: page.nextCursor! });
    expect(next).toEqual({ items: [other], nextCursor: null, truncated: false });
    await expect(mock.invoke('span_tool_events', { spanId, limit: 501 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mock.invoke('span_tool_events', { spanId, limit: 1, cursor: 'bad!' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mock.invoke('board_snapshot', { limit: 0, onlyWaiting: false })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('rebuilds the running Codex process list after reloading chat through the actual mock IPC', async () => {
    const oldUrl = window.location.href;
    vi.stubEnv('VITE_IPC_MOCK', '1');
    window.history.replaceState(null, '', '/?stage=chat');
    resetIpcBackend();
    resetChatStore();
    const mock = await getBackend() as MockBackend;
    created.push(mock);
    vi.useFakeTimers();
    const store = () => useChatStore.getState();
    try {
      await mock.listen('run:agent-event', (raw) => store().applyAgentEvent((raw as EventEnvelope<AgentEventPayload>).data));
      const open = store().open('s-mock-1');
      await vi.advanceTimersByTimeAsync(50);
      await open;
      const start = ipc.runStart({
        sessionId: 's-mock-1', prompt: 'Review the IPC contract', refs: [],
        target: { role: 'codex', alias: 'sol', effort: 'high', node: 'local' },
      });
      await vi.advanceTimersByTimeAsync(60);
      const { spanId } = await start;
      await vi.advanceTimersByTimeAsync(1350);
      const live = store().live[spanId].toolEvents;
      expect(live).toHaveLength(1);
      expect(live[0].status).toBe('ok');
      await vi.advanceTimersByTimeAsync(900);

      resetChatStore();
      const reopened = store().open('s-mock-1');
      await vi.advanceTimersByTimeAsync(50);
      await reopened;
      expect(store().live[spanId]).toBeUndefined();
      const span = findSpan(store().turns, spanId)!;
      expect(span).toMatchObject({ state: 'done', usage: { tokensIn: 1820, tokensOut: 214 } });
      const history = store().loadToolEvents(spanId);
      await vi.advanceTimersByTimeAsync(50);
      await history;
      expect(selectSpanToolEvents(store(), span)).toEqual(live);
    } finally {
      resetChatStore();
      resetIpcBackend();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      window.history.replaceState(null, '', oldUrl);
    }
  });

  it('reads only archived sandbox output, and explicitly confirms discard after isolation GC', async () => {
    const mock = backend('orch-done');
    const run = await fixtureRun(mock);
    const card = run.taskCards[0];
    const output = card.outputs[0];
    const req = { runId: run.id, taskCardId: card.id, relPath: output.relPath, attempt: output.attempt };
    expect(await mock.invoke('sandbox_artifact_read', { ...req, maxPreviewBytes: 7 })).toMatchObject({
      sha256: output.sha256, bytes: output.bytes, content: '# Accep', truncated: true,
    });
    await expect(mock.invoke('sandbox_artifact_read', { ...req, relPath: '../README.md' }))
      .rejects.toMatchObject({ code: 'SANDBOX_VIOLATION' });

    const transportId = remoteTransportOf(mock);
    const preview = await mock.invoke('remote_iso_gc', { transportId, req: { dryRun: true } });
    const ref = preview.deleted[0];
    expect(ref.reason).toBe('would_delete');
    const targets = [{ projectId: ref.projectId, refName: ref.refName, remoteJobId: ref.remoteJobId! }];
    await expect(mock.invoke('remote_job_discard', { transportId, req: { targets, confirmed: false } }))
      .rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED', detail: { reason: 'remote_redispatch' } });
    expect((await mock.invoke('remote_job_discard', { transportId, req: { targets, confirmed: true } })).skipped[0].reason)
      .toBe('isolation_ref_not_released');
    expect((await mock.invoke('remote_iso_gc', { transportId, req: { dryRun: false } })).deleted[0].state).toBe('gc_deleted');
    expect(await mock.invoke('remote_job_discard', { transportId, req: { targets, confirmed: true } }))
      .toEqual({ discarded: [ref.remoteJobId], skipped: [], errors: [] });
  });

  it('mirrors M3 alias evidence, dual-node routing, inspection and guarded remote writes', async () => {
    const mock = backend('orch-done');
    const aliases = await mock.invoke('aliases_snapshot', undefined);
    expect(aliases.remoteFallbackAuto).toBe(true);
    expect(aliases.nodes.find(({ id }) => id === 'remote-mac-b')).toMatchObject({
      enabled: true, agents: ['claude'], providers: ['anthropic'],
    });
    expect(aliases.executables.find(({ id }) => id === 'codex')?.profiles?.['sandbox-write'].verified).toBe('live');
    for (const [id, effort] of [['opus', 'xhigh'], ['fable', 'high']]) {
      expect(aliases.aliases.find((alias) => alias.id === id)?.efforts.find((item) => item.effort === effort)?.verified).toBe('live');
    }
    const primary = mock.state.nodes.find(({ id }) => id === 'remote-mac-a')!;
    primary.online = false;
    const projectId = mock.state.projects[0].remoteProjectId!;
    const transportId = remoteTransportOf(mock);
    const route = await mock.invoke('remote_route_preview', { transportId, req: { projectId } });
    expect(route).toMatchObject({ selectedNodeId: 'remote-mac-b', selectedAgent: 'claude' });
    expect(route.candidates[0]).toMatchObject({ nodeId: 'remote-mac-a', eligible: false, reasons: ['NODE_NOT_ONLINE'] });

    const ref = mock.state.isoRefs[0];
    const taskId = ref.remoteJobId!;
    const taskSpan = [...mock.state.turns.values()].flatMap((turns) => turns.flatMap((turn) => turn.spans))
      .find((span) => span.id === ref.spanId)!;
    taskSpan.remoteState = 'review';
    ref.remoteState = 'review';
    expect(taskSpan.runner).toBe(transportId);
    expect(await mock.invoke('remote_job_inspect', { transportId, req: { taskId } }))
      .toMatchObject({ task: { taskId, state: 'review' }, verification: { valid: true } });
    expect((await mock.invoke('remote_job_diff', { transportId, req: { taskId } })).patch).toContain('+sample');
    await expect(mock.invoke('remote_job_review', { transportId, req: { taskId, decision: 'approve', confirmed: false } }))
      .rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED', detail: { reason: 'remote_redispatch' } });
    expect(taskSpan.remoteState).toBe('review');
    expect(await mock.invoke('remote_job_review', { transportId, req: { taskId, decision: 'approve', confirmed: true } }))
      .toMatchObject({ taskId, state: 'approved' });
    await expect(mock.invoke('remote_job_merge', { transportId, req: { taskId, confirmed: false } }))
      .rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED', detail: { reason: 'remote_redispatch' } });
    expect(taskSpan.remoteState).toBe('approved');
    expect(await mock.invoke('remote_job_merge', { transportId, req: { taskId, confirmed: true } }))
      .toMatchObject({ taskId, state: 'done' });
    expect(ref.state).toBe('released');
    primary.detail = 'REMOTE_AUTH_FAILED';
    await expect(mock.invoke('remote_job_inspect', { transportId, req: { taskId } }))
      .rejects.toMatchObject({ code: 'REMOTE_AUTH_FAILED' });
  });
});
