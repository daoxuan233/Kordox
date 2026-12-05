/**
 * FE-04 chat store 单测：session_detail 快照 + run:span 的 rev 合并、未知 turn 触发静默刷新、
 * run:agent-event 按 sourceSeq 去重与工具事件配对、上文携带计算（6 轮 / 24 KiB）、transcript_page 必传 limit 与 LRU 3。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（测试不直接引用开发态 mock 目录，G0）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIMITS, type SpanView, type TranscriptPageReq, type TurnView } from '../../ipc/types';
import {
  TRANSCRIPT_CACHE_SPANS,
  TRANSCRIPT_PAGE_LIMIT,
  computeHistoryCarry,
  isChatSettled,
  reduceAgentEvent,
  resetChatStore,
  useChatStore,
  type SpanLive,
} from '../chat';

const fake = vi.hoisted(() => ({
  ipc: {
    sessionDetail: vi.fn(),
    transcriptPage: vi.fn(),
  },
}));

vi.mock('../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

function span(overrides: Partial<SpanView> = {}): SpanView {
  return {
    id: 'sp-1',
    sessionId: 's-1',
    turnId: 't-1',
    parentSpanId: null,
    role: 'controller',
    provider: 'google',
    executable: 'agy',
    modelAlias: 'hydrogen',
    cliModel: 'gemini-4-hydrogen-low',
    effort: 'low',
    execNode: 'local-win',
    runner: 'local',
    state: 'running',
    queuedAt: 1000,
    startedAt: 1200,
    endedAt: null,
    exitCode: null,
    errorCode: null,
    errorMessage: null,
    finalText: null,
    transcriptLines: 2,
    transcriptSha256: null,
    parserCaps: { file: false, mcp: false, skill: false, usage: false, duration: false },
    remoteTaskId: null,
    remoteState: null,
    rev: 1,
    ...overrides,
  };
}

function turn(overrides: Partial<TurnView> = {}): TurnView {
  return {
    id: 't-1',
    seq: 1,
    userPrompt: '你好',
    refs: [],
    createdAt: 1000,
    replyText: null,
    spans: [span()],
    ...overrides,
  };
}

const emptyLive: SpanLive = {
  text: '',
  toolEvents: [],
  usage: null,
  resultDurationMs: null,
  lastSourceSeq: -1,
  tickLastSeq: -1,
  tickLines: 0,
};

beforeEach(() => {
  vi.clearAllMocks(); // 调用计数逐测试隔离（toHaveBeenCalledTimes / toHaveBeenNthCalledWith 断言依赖）
  resetChatStore();
  fake.ipc.sessionDetail.mockImplementation(async () => ({
    session: { id: 's-1' },
    turns: [turn()],
  }));
  fake.ipc.transcriptPage.mockImplementation(async (req: TranscriptPageReq) => {
    const from = req.afterSeq === undefined ? 0 : req.afterSeq + 1;
    const total = 1200;
    const lines = Array.from({ length: Math.max(0, Math.min(req.limit, total - from)) }, (_, i) => ({
      seq: from + i,
      stream: 'stdout' as const,
      text: `line ${from + i}`,
      lossy: false,
      receivedAt: 0,
    }));
    return { lines, lastSeq: lines.length ? lines[lines.length - 1].seq : (req.afterSeq ?? -1), eof: from + lines.length >= total };
  });
});

afterEach(() => {
  resetChatStore();
});

describe('chat store · 会话快照与 run:span 合并', () => {
  it('open 读取 session_detail；同一会话重复打开被跳过（StrictMode 安全）', async () => {
    await useChatStore.getState().open('s-1');
    await useChatStore.getState().open('s-1');
    expect(fake.ipc.sessionDetail).toHaveBeenCalledTimes(1);
    expect(fake.ipc.sessionDetail).toHaveBeenCalledWith({ sessionId: 's-1' });
    expect(useChatStore.getState()).toMatchObject({ sessionId: 's-1', status: 'ready' });
    expect(isChatSettled(useChatStore.getState(), 's-1')).toBe(true);
    expect(isChatSettled(useChatStore.getState(), 's-2')).toBe(false);
    expect(isChatSettled(useChatStore.getState(), null)).toBe(true);
  });

  it('rev 单调：过期 / 重复事件被丢弃，较新的版本替换；done 时补上 turn.replyText', async () => {
    await useChatStore.getState().open('s-1');
    const store = useChatStore.getState();
    store.applySpan(span({ rev: 3, state: 'running' }));
    store.applySpan(span({ rev: 2, state: 'queued' })); // 过期
    store.applySpan(span({ rev: 3, state: 'failed' })); // 重复
    expect(useChatStore.getState().turns[0].spans[0]).toMatchObject({ rev: 3, state: 'running' });

    useChatStore.getState().applySpan(span({ rev: 4, state: 'done', finalText: '完成', endedAt: 5000 }));
    const t = useChatStore.getState().turns[0];
    expect(t.spans[0]).toMatchObject({ rev: 4, state: 'done' });
    expect(t.replyText).toBe('完成');
  });

  it('其他会话的 span 被忽略；未知 turn 触发静默刷新快照（拿到 userPrompt / refs）', async () => {
    await useChatStore.getState().open('s-1');
    useChatStore.getState().applySpan(span({ id: 'sp-x', sessionId: 's-2', turnId: 't-x' }));
    expect(useChatStore.getState().latestSpans['sp-x']).toBeUndefined();

    fake.ipc.sessionDetail.mockImplementationOnce(async () => ({
      session: { id: 's-1' },
      turns: [turn(), turn({ id: 't-2', seq: 2, userPrompt: '第二轮', spans: [span({ id: 'sp-2', turnId: 't-2', rev: 1 })] })],
    }));
    useChatStore.getState().applySpan(span({ id: 'sp-2', turnId: 't-2', rev: 2, state: 'running' }));
    await vi.waitFor(() => expect(fake.ipc.sessionDetail).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(useChatStore.getState().turns).toHaveLength(2));
    // 快照里的 rev 1 被事件缓存中的 rev 2 修正（防竞态回退）
    expect(useChatStore.getState().turns[1].spans[0]).toMatchObject({ id: 'sp-2', rev: 2 });
    expect(useChatStore.getState().status).toBe('ready');
  });

  it('切换会话时丢弃过期响应', async () => {
    let release: (value: unknown) => void = () => undefined;
    fake.ipc.sessionDetail.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const first = useChatStore.getState().open('s-1');
    fake.ipc.sessionDetail.mockImplementationOnce(async () => ({ session: { id: 's-2' }, turns: [] }));
    await useChatStore.getState().open('s-2');
    release({ session: { id: 's-1' }, turns: [turn()] });
    await first;
    expect(useChatStore.getState()).toMatchObject({ sessionId: 's-2', status: 'ready', turns: [] });
  });
});

describe('chat store · run:agent-event', () => {
  it('textDelta 累加、按 sourceSeq 去重；toolCall / toolResult 按 callId 配对；usage 记录', () => {
    let live = reduceAgentEvent(emptyLive, 'sp-1', { spanId: 'sp-1', sourceSeq: 1, event: { kind: 'textDelta', text: '你' } });
    live = reduceAgentEvent(live, 'sp-1', { spanId: 'sp-1', sourceSeq: 2, event: { kind: 'textDelta', text: '好' } });
    // FE-09：同一负载重复投递（同 sourceSeq + 同事件指纹）→ 去重；更小的 sourceSeq → 过期丢弃。
    // 同一原始行派生的不同事件共享 sourceSeq（pump.rs），由 ipc-reconciliation.test.ts 覆盖。
    live = reduceAgentEvent(live, 'sp-1', { spanId: 'sp-1', sourceSeq: 2, event: { kind: 'textDelta', text: '好' } });
    live = reduceAgentEvent(live, 'sp-1', { spanId: 'sp-1', sourceSeq: 1, event: { kind: 'textDelta', text: '过期' } });
    expect(live.text).toBe('你好');

    live = reduceAgentEvent(live, 'sp-1', {
      spanId: 'sp-1',
      sourceSeq: 3,
      event: { kind: 'toolCall', shape: 'file', name: 'read_file', target: 'src/main.rs', callId: 'c1' },
    });
    live = reduceAgentEvent(live, 'sp-1', {
      spanId: 'sp-1',
      sourceSeq: 4,
      event: { kind: 'toolCall', shape: 'tool', name: 'shell', target: 'rg --files', callId: 'c2' },
    });
    live = reduceAgentEvent(live, 'sp-1', {
      spanId: 'sp-1',
      sourceSeq: 5,
      event: { kind: 'toolResult', callId: 'c1', ok: true, durationMs: 42 },
    });
    expect(live.toolEvents.map((e) => [e.name, e.status, e.durationMs])).toEqual([
      ['read_file', 'ok', 42],
      ['shell', 'running', null],
    ]);

    live = reduceAgentEvent(live, 'sp-1', {
      spanId: 'sp-1',
      sourceSeq: 6,
      event: { kind: 'usage', input: 1820, output: 214, cached: null },
    });
    expect(live.usage).toEqual({ input: 1820, output: 214, cached: null });
  });

  it('applyAgentEvent / applyTick 写入 live 缓存', () => {
    const store = useChatStore.getState();
    store.applyAgentEvent({ spanId: 'sp-9', sourceSeq: 0, event: { kind: 'message', text: '整段' } });
    store.applyTick({ spanId: 'sp-9', lastSeq: 10, lines: 11 });
    store.applyTick({ spanId: 'sp-9', lastSeq: 5, lines: 6 }); // 回退的 tick 被忽略
    expect(useChatStore.getState().live['sp-9']).toMatchObject({ text: '整段', tickLastSeq: 10, tickLines: 11 });
  });
});

describe('上文携带（定稿 §6.7）', () => {
  it('最多 6 轮已完成；未完成的轮次跳过；超过 24 KiB 时整轮停止', () => {
    const turns = Array.from({ length: 8 }, (_, i) => turn({ id: `t-${i}`, seq: i + 1, userPrompt: 'q', replyText: 'a' }));
    expect(computeHistoryCarry(turns)).toMatchObject({ turns: 6, maxTurns: LIMITS.historyMaxTurns, maxBytes: LIMITS.historyMaxBytes });

    const withPending = [...turns.slice(0, 2), turn({ id: 't-p', seq: 9, replyText: null })];
    expect(computeHistoryCarry(withPending).turns).toBe(2);

    const big = [
      turn({ id: 'a', seq: 1, userPrompt: 'x'.repeat(20_000), replyText: 'y' }),
      turn({ id: 'b', seq: 2, userPrompt: 'x'.repeat(10_000), replyText: 'y' }),
    ];
    expect(computeHistoryCarry(big)).toMatchObject({ turns: 1, bytes: 10_001 });
    expect(computeHistoryCarry([]).turns).toBe(0);
  });
});

describe('transcript_page 分页缓存', () => {
  it('每次调用都显式传 limit（1..=2000）；afterSeq 取已加载的最大 seq', async () => {
    const store = useChatStore.getState();
    await store.loadTranscript('sp-1');
    await useChatStore.getState().loadTranscript('sp-1');
    expect(fake.ipc.transcriptPage).toHaveBeenNthCalledWith(1, { spanId: 'sp-1', limit: TRANSCRIPT_PAGE_LIMIT });
    expect(fake.ipc.transcriptPage).toHaveBeenNthCalledWith(2, {
      spanId: 'sp-1',
      afterSeq: TRANSCRIPT_PAGE_LIMIT - 1,
      limit: TRANSCRIPT_PAGE_LIMIT,
    });
    for (const [req] of fake.ipc.transcriptPage.mock.calls as [TranscriptPageReq][]) {
      expect(Number.isInteger(req.limit)).toBe(true);
      expect(req.limit).toBeGreaterThanOrEqual(1);
      expect(req.limit).toBeLessThanOrEqual(LIMITS.transcriptPageMax);
    }
    const cache = useChatStore.getState().transcripts['sp-1'];
    expect(cache.lines).toHaveLength(TRANSCRIPT_PAGE_LIMIT * 2);
    expect(cache.lastSeq).toBe(TRANSCRIPT_PAGE_LIMIT * 2 - 1);
    expect(cache.eof).toBe(false);
  });

  it('LRU 只保留最近 3 个 span 的原始流', async () => {
    for (const id of ['a', 'b', 'c', 'd']) await useChatStore.getState().loadTranscript(id);
    const state = useChatStore.getState();
    expect(state.transcriptOrder).toEqual(['b', 'c', 'd']);
    expect(Object.keys(state.transcripts).sort()).toEqual(['b', 'c', 'd']);
    expect(state.transcriptOrder).toHaveLength(TRANSCRIPT_CACHE_SPANS);
  });

  it('读取失败记录 AppError，不清空已加载内容', async () => {
    await useChatStore.getState().loadTranscript('sp-1');
    fake.ipc.transcriptPage.mockRejectedValueOnce({ code: 'NOT_FOUND', message: 'gone', retryable: false });
    await useChatStore.getState().loadTranscript('sp-1');
    const cache = useChatStore.getState().transcripts['sp-1'];
    expect(cache.status).toBe('error');
    expect(cache.error?.code).toBe('NOT_FOUND');
    expect(cache.lines).toHaveLength(TRANSCRIPT_PAGE_LIMIT);
  });
});
