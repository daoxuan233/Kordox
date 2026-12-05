import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Page, SessionDetail, SpanToolEvent, SpanView, TurnView } from '../../ipc/types';
import {
  findSpan, readSpanUsage, resetChatStore, selectSpanToolEvents, spanDispatchedAt, spanStep,
  TOOL_EVENTS_PAGE_LIMIT, useChatStore,
} from '../chat';

const { ipc } = vi.hoisted(() => ({ ipc: { sessionDetail: vi.fn(), spanToolEvents: vi.fn(), orchGet: vi.fn() } }));
vi.mock('../../ipc/client', () => ({ ipc }));

const edge = { runId: 'orch-1', state: 'execution', level: 'L3', pendingDecisionId: null } as const;

function span(overrides: Partial<SpanView> = {}): SpanView {
  return {
    id: 'main', sessionId: 's-1', turnId: 't-1', parentSpanId: null, role: 'controller', provider: 'google',
    executable: 'agy', modelAlias: 'hydrogen', cliModel: 'mock', effort: 'low', execNode: 'local-win', runner: 'local',
    state: 'running', queuedAt: 0, startedAt: 2, endedAt: null, exitCode: null, errorCode: null, errorMessage: null,
    finalText: null, transcriptLines: 0, transcriptSha256: null,
    parserCaps: { file: true, mcp: true, skill: false, usage: true, duration: true }, remoteTaskId: null,
    remoteState: null, rev: 1, ...overrides,
  };
}

function detail(spans: SpanView[], patch: Partial<TurnView> = {}): SessionDetail {
  return {
    session: {
      id: 's-1', projectId: 'p-1', title: 'M2', status: 'running', updatedAt: 1, lastReplyPreview: null,
      activeSpanCount: spans.length, lastErrorCode: null,
    },
    turns: [{ id: 't-1', seq: 1, userPrompt: 'Plan', refs: [], createdAt: 1, replyText: null, spans, ...patch }],
  };
}

function event(overrides: Partial<SpanToolEvent> = {}): SpanToolEvent {
  return {
    id: 'a', spanId: 'main', shape: 'file', title: 'read', target: 'README.md', durationMs: 5,
    tokensIn: null, tokensOut: null, ok: true, callId: 'c', sourceSeq: 2, occurredAt: 10, ...overrides,
  };
}

function page(items: SpanToolEvent[], nextCursor: string | null = null): Page<SpanToolEvent> {
  return { items, nextCursor, truncated: nextCursor !== null };
}

const state = () => useChatStore.getState();
const tools = (id = 'main') => selectSpanToolEvents(state(), findSpan(state().turns, id)!);

beforeEach(() => {
  vi.resetAllMocks();
  resetChatStore();
  ipc.orchGet.mockRejectedValue({ code: 'NOT_FOUND' });
});

describe('reply span precedence', () => {
  it('never lets a root or child replace an explicit reply; a nested reply span can update it', async () => {
    const root = span({ id: 'root' });
    const child = span({ id: 'child', parentSpanId: 'root' });
    const reply = span({ id: 'reply', parentSpanId: 'root' });
    ipc.sessionDetail.mockResolvedValue(detail([root, child, reply], { replySpanId: 'reply', replyText: 'existing' }));
    await state().open('s-1');
    for (const candidate of [root, child]) state().applySpan({ ...candidate, state: 'done', finalText: 'wrong', rev: 2 });
    expect(state().turns[0].replyText).toBe('existing');
    state().applySpan({ ...reply, state: 'done', finalText: 'summary', rev: 2 });
    expect(state().turns[0].replyText).toBe('summary');
    await state().refresh(); // The stale snapshot reconciliation obeys the same ownership rule.
    expect(state().turns[0].replyText).toBe('summary');
  });

  it('does not promote even a terminal root while the orchestrator has not selected a reply span', async () => {
    const root = span();
    ipc.sessionDetail.mockResolvedValue(detail([root], { orchestration: edge, replySpanId: null }));
    await state().open('s-1');
    state().applySpan({ ...root, state: 'done', finalText: 'proposal', rev: 2 });
    state().applySpan({ ...root, id: 'child', parentSpanId: root.id, state: 'done', finalText: 'review', rev: 1 });
    expect(state().turns[0].replyText).toBeNull();
    await state().refresh();
    expect(state().turns[0].replyText).toBeNull();
  });
});

describe('tool history LRU', () => {
  it('keeps live process events while running and rebuilds the same rendered fields on terminal read and after reload', async () => {
    const liveSpan = span();
    ipc.sessionDetail.mockResolvedValue(detail([liveSpan]));
    ipc.spanToolEvents.mockResolvedValue(page([event()]));
    await state().open('s-1');
    state().applyAgentEvent({ spanId: 'main', sourceSeq: 2,
      event: { kind: 'toolCall', shape: 'file', name: 'read', target: 'README.md', callId: 'c' } });
    state().applyAgentEvent({ spanId: 'main', sourceSeq: 3,
      event: { kind: 'toolResult', callId: 'c', ok: true, durationMs: 5 } });
    const runtime = tools();
    expect(runtime).toHaveLength(1);
    const stop = state().watchToolEvents('main');
    expect(ipc.spanToolEvents).not.toHaveBeenCalled();
    const terminal = span({ state: 'done', rev: 2, dispatchedAt: 1,
      usage: { tokensIn: 0, tokensOut: 7, tokensCached: null, sourceSeq: 4, occurredAt: 5 } });
    state().applySpan(terminal);
    expect(ipc.spanToolEvents).toHaveBeenCalledExactlyOnceWith({ spanId: 'main', limit: TOOL_EVENTS_PAGE_LIMIT });
    expect(tools()).toBe(runtime); // Until the first archival page arrives.
    await Promise.resolve();
    expect(tools()).toEqual(runtime);
    expect(tools()).not.toBe(runtime);
    stop();

    resetChatStore();
    ipc.sessionDetail.mockResolvedValue(detail([terminal]));
    await state().open('s-1');
    expect(state().live).toEqual({});
    await state().loadToolEvents('main');
    expect(tools()).toEqual(runtime);
    expect(state().toolHistory.main.items).toEqual([event()]);
    expect(readSpanUsage(terminal)).toEqual({ status: 'recorded', usage: { input: 0, output: 7, cached: null } });
    expect(readSpanUsage(liveSpan)).toEqual({ status: 'not_reported', usage: null });
    expect(readSpanUsage(span({ parserCaps: { ...terminal.parserCaps, usage: false } }))).toEqual({ status: 'not_recorded', usage: null });
    expect(spanDispatchedAt(terminal)).toBe(1);
    expect(spanDispatchedAt(liveSpan)).toBeNull();
    expect(spanStep(terminal)).toBeNull();
  });

  it('restarts an active-span read at terminal, and does not accept the obsolete in-flight response', async () => {
    const liveSpan = span();
    ipc.sessionDetail.mockResolvedValue(detail([liveSpan]));
    await state().open('s-1');
    let resolveOld!: (result: Page<SpanToolEvent>) => void;
    ipc.spanToolEvents.mockImplementationOnce(() => new Promise<Page<SpanToolEvent>>((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce(page([event({ title: 'terminal' })]));
    const stop = state().watchToolEvents('main');
    state().applySpan({ ...liveSpan, state: 'done', rev: 2 });
    await Promise.resolve();
    resolveOld(page([event({ title: 'active' })], 'stale-cursor'));
    await Promise.resolve();
    expect(tools().map(({ name }) => name)).toEqual(['terminal']);
    expect(state().toolHistory.main.nextCursor).toBeNull();
    stop();
  });

  it('merges cursor pages by sourceSeq + shape + title and fallback (occurredAt, id), and retains just the 3 most recently used spans', async () => {
    const done = ['main', 'b', 'c', 'd'].map((id) => span({ id, state: 'done' }));
    ipc.sessionDetail.mockResolvedValue(detail(done));
    await state().open('s-1');
    const unsequenced = event({ id: 'z', sourceSeq: null, occurredAt: 20, title: 'approval' });
    ipc.spanToolEvents.mockResolvedValueOnce(page([event(), unsequenced], 'from-first'))
      .mockResolvedValueOnce(page([
        event({ id: 'b', durationMs: 10 }), event({ id: 'c', title: 'different' }),
        unsequenced, { ...unsequenced, id: 'zz' },
      ])).mockResolvedValue(page([]));
    await state().loadToolEvents('main');
    await state().loadToolEvents('main');
    expect(ipc.spanToolEvents).toHaveBeenLastCalledWith({ spanId: 'main', limit: TOOL_EVENTS_PAGE_LIMIT, cursor: 'from-first' });
    expect(state().toolHistory.main.items.map(({ id }) => id)).toEqual(['b', 'c', 'z', 'zz']);
    await state().loadToolEvents('b');
    await state().loadToolEvents('c');
    state().watchToolEvents('main')();
    await state().loadToolEvents('d');
    expect(state().toolHistoryOrder).toEqual(['c', 'main', 'd']);
    expect(state().toolHistory.b).toBeUndefined();
  });
});
