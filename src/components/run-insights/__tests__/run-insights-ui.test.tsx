/**
 * 运行洞察界面单测（IPC 经 vi.mock 替换 src/ipc/client；夹具按生成绑定类型构造，不引用开发态 mock 目录）。
 *
 * 覆盖：时间线未知 kind 通用行与「加载更多」游标；翻页在途期间被 LRU 淘汰时丢弃该页并从头重读（前缀连续），
 * 已排队的「结束后再拉一次」随淘汰清除（不复活）；隔离等级未知不显示 Strong、节点来源只显示通过安全校验的化名、
 * 无单字母节点徽章；其他会话的运行按需读取 span（不触碰聊天区 store，迟到结果丢弃；在途期间被淘汰后重新打开立即
 * 重读）；预算「成本未知」与「本次不限」「未设上限」相互独立；trace 开关写入失败回滚、切换项目 / 卸载时作废在途
 * 写入（不回滚、不复位、不发 Toast）；等待并续跑三态、requestId 语义与结果保留显示；切流 Toast（同步发出、遵守
 * TOAST_MAX、启动前的切流直接不提示、同一事件键只提示一次、去重表有上限且命中时刷新 LRU）；侧栏懒注册与
 * trace / Eval 懒视图；源码零定时器。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../../ipc/errors';
import type { DecisionView, NodeStatus, OrchestrationRunView, RunEventView, SpanView, StepView } from '../../../ipc/types';
import { resetChatStore, useChatStore } from '../../../state/chat';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { getDrawerPanel } from '../../../state/drawerRegistry';
import { resetOrchestrationStore, useOrchestrationStore } from '../../../state/orchestration';
import {
  MAX_CACHED_SESSIONS,
  MAX_NOTIFIED_RUNS,
  MAX_TRACKED_RUNS,
  RUN_INSIGHTS_PANEL,
  SEAT_SWITCH_TOAST_TITLE,
  loadRunEvents,
  loadSessionSpans,
  notifiedRunCount,
  notifiedWatermark,
  openRunInsights,
  resetRunInsightsStore,
  syncRunEvents,
  useRunInsightsStore,
  type RunEventsFeed,
} from '../../../state/runInsights';
import { TOAST_MAX, toast, useToastStore } from '../../../state/toast';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { BudgetMeter } from '../BudgetMeter';
import { IsolationBadge } from '../IsolationBadge';
import { RunInsightsButton } from '../RunInsightsButton';
import { RunTimeline } from '../RunTimeline';
import { TraceToggle } from '../TraceToggle';
import { WaitAndResume } from '../WaitAndResume';

const fake = vi.hoisted(() => ({
  ipc: {
    runEventsPage: vi.fn(),
    orchWaitAndResume: vi.fn(),
    orchGet: vi.fn(),
    sessionDetail: vi.fn(),
    traceRecordEnabledGet: vi.fn(),
    traceRecordEnabledSet: vi.fn(),
    traceInspect: vi.fn(),
    evalReportRead: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', async (importOriginal) => ({
  ipc: fake.ipc,
  createIpcScope: (await importOriginal<typeof import('../../../ipc/client')>()).createIpcScope,
  getIpcBackendEpoch: () => 0,
  subscribeIpcBackendEpoch: () => () => undefined,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

/* ───────────────────────── 夹具（生成绑定形状） ───────────────────────── */

const NOW = Date.now();
const RUN_ID = 'run-ri';

function ev(seq: number, kind: string, summary: Record<string, unknown> = {}, createdAt = NOW + seq): RunEventView {
  return { seq, kind, schemaVersion: 1, createdAt, summary };
}

function span(id: string, overrides: Partial<SpanView> = {}): SpanView {
  return {
    id,
    sessionId: 's-1',
    turnId: 't-1',
    parentSpanId: null,
    role: 'codex',
    provider: 'openai',
    executable: 'codex',
    modelAlias: 'gpt-codex',
    cliModel: 'gpt-codex',
    effort: 'high',
    execNode: 'local',
    runner: 'local',
    state: 'done',
    queuedAt: NOW,
    startedAt: NOW,
    endedAt: NOW,
    exitCode: 0,
    errorCode: null,
    errorMessage: null,
    finalText: null,
    transcriptLines: 0,
    transcriptSha256: null,
    parserCaps: { file: false, mcp: false, skill: false, usage: false, duration: false },
    remoteJobId: null,
    remoteState: null,
    rev: 1,
    ...overrides,
  };
}

function step(seq: number, overrides: Partial<StepView> = {}): StepView {
  return {
    workflowNodeId: 'exec',
    id: `step-${seq}`,
    seq,
    phase: 'execution',
    kind: 'execution',
    role: 'codex',
    slot: 'executor',
    round: 1,
    attempt: 1,
    taskCardId: null,
    subjectStepId: null,
    spanId: `span-${seq}`,
    state: 'pending',
    outputSummary: null,
    outputError: null,
    createdAt: NOW,
    startedAt: null,
    endedAt: null,
    ...overrides,
  };
}

function decision(overrides: Partial<DecisionView> = {}): DecisionView {
  return {
    id: 'dec-cap',
    kind: 'capacity_exhausted',
    state: 'resolved',
    taskCardId: null,
    stepId: 'step-1',
    anchorSpanId: 'span-1',
    title: 'Execution capacity exhausted',
    context: '{}',
    options: [],
    choice: 'wait_and_resume',
    note: null,
    createdAt: NOW,
    resolvedAt: NOW,
    rev: 2,
    ...overrides,
  };
}

function run(overrides: Partial<OrchestrationRunView> = {}): OrchestrationRunView {
  return {
    id: RUN_ID,
    sessionId: 's-1',
    turnId: 't-1',
    projectId: 'p-1',
    smdp: null,
    state: 'execution',
    resumeState: null,
    mode: 'auto',
    execution: 'sandbox',
    writeIsolation: 'write_lock',
    triage: null,
    route: [],
    routeAdjustments: [],
    review: { master: true, r1: true, r2: true, r3: true, r3Limit: 2 },
    aliasesRevision: 'rev-1',
    steps: [],
    taskCards: [],
    reviews: [],
    decisions: [],
    queuedDecisionCount: 0,
    summarySpanId: null,
    replanCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    endedAt: null,
    errorCode: null,
    errorMessage: null,
    rev: 7,
    ...overrides,
  };
}

function feed(events: RunEventView[], patch: Partial<RunEventsFeed> = {}): RunEventsFeed {
  return { events, cursor: events.at(-1)?.seq ?? 0, hasMore: false, loaded: true, loading: false, error: null, ...patch };
}

const NODES = [{ id: 'dev-7f3a', display: 'studio-mac', runner: 'asnode', enabled: true, online: true, agents: [], providers: [], runningSpans: 0, lastProbeAt: null, detail: null, maxConcurrent: 1 }] as NodeStatus[];

function page(items: RunEventView[], hasMore = false) {
  return { items, nextSeq: items.at(-1)?.seq ?? 0, hasMore };
}

function switchEvent(seq: number, createdAt = NOW + seq, extra: Record<string, unknown> = {}): RunEventView {
  return ev(seq, 'seat.switched', { fromProvider: 'openai', toProvider: 'anthropic', latency_ms: 1000 + seq, ...extra }, createdAt);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function mountPanel(runId = RUN_ID) {
  await act(async () => {
    await openRunInsights(runId);
  });
  const Panel = getDrawerPanel(RUN_INSIGHTS_PANEL);
  if (!Panel) throw new Error('运行洞察面板未注册');
  return render(<Panel close={() => undefined} />);
}

beforeEach(() => {
  resetOrchestrationStore();
  resetRunInsightsStore();
  resetChatStore();
  resetCliStatusStore();
  resetUiStore();
  useToastStore.getState().clear();
  fake.ipc.runEventsPage.mockResolvedValue(page([]));
  fake.ipc.orchGet.mockImplementation(({ runId }: { runId: string }) => Promise.resolve(run({ id: runId })));
  fake.ipc.sessionDetail.mockResolvedValue({ session: {}, turns: [] });
  fake.ipc.traceRecordEnabledGet.mockResolvedValue(false);
  fake.ipc.traceRecordEnabledSet.mockImplementation((_projectId: string, enabled: boolean) => Promise.resolve(enabled));
});

afterEach(() => {
  cleanup();
});

/* ───────────────────────── 时间线 ───────────────────────── */

describe('run_events 时间线', () => {
  it('未知 kind 显示通用行「未知事件：<kind>」，不崩溃、不丢行；按 step 分组', () => {
    const events = [ev(1, 'run.started', { state: 'execution' }), ev(2, 'step.dispatched', { seq: 1, attempt: 1 }), ev(3, 'kind.from.future', {})];
    render(<RunTimeline runId={RUN_ID} run={run()} feed={feed(events)} spans={{}} nodes={null} />);
    expect(screen.getByText('未知事件：kind.from.future')).toBeTruthy();
    const rows = document.querySelectorAll('.ri-event');
    expect(rows).toHaveLength(3);
    expect(document.querySelector('[data-group="step:1"]')).toBeTruthy();
    expect(screen.getByText('已读取 3 条已提交事件')).toBeTruthy();
  });

  it('「加载更多」由用户触发，按 after_seq 游标读取下一页', async () => {
    useRunInsightsStore.setState({ feeds: { [RUN_ID]: feed([ev(1, 'run.started')], { hasMore: true, cursor: 1 }) }, order: [RUN_ID] });
    fake.ipc.runEventsPage.mockResolvedValueOnce(page([ev(2, 'run.changed', { state: 'execution' })]));
    function Harness() {
      const current = useRunInsightsStore((state) => state.feeds[RUN_ID]);
      return <RunTimeline runId={RUN_ID} run={run()} feed={current} spans={{}} nodes={null} />;
    }
    render(<Harness />);
    fireEvent.click(screen.getByTestId('ri-timeline-more'));
    await waitFor(() => expect(screen.getByText('已读取 2 条已提交事件')).toBeTruthy());
    expect(fake.ipc.runEventsPage).toHaveBeenCalledWith({ runId: RUN_ID, afterSeq: 1, limit: 200 });
  });

  it('翻页在途期间被 LRU 淘汰：丢弃尾页、不复活时间线；重新打开从首页读取完整前缀', async () => {
    useRunInsightsStore.setState({ feeds: { [RUN_ID]: feed([ev(1, 'run.started')], { hasMore: true, cursor: 1 }) }, order: [RUN_ID] });
    const tail = deferred<ReturnType<typeof page>>();
    fake.ipc.runEventsPage.mockImplementationOnce(() => tail.promise);
    const pending = loadRunEvents(RUN_ID);
    expect(fake.ipc.runEventsPage).toHaveBeenLastCalledWith({ runId: RUN_ID, afterSeq: 1, limit: 200 });
    // 其他运行陆续被跟踪，把 RUN_ID 挤出 LRU（未聚焦）
    for (let index = 0; index < MAX_TRACKED_RUNS; index += 1) syncRunEvents(run({ id: `other-${index}` }));
    expect(useRunInsightsStore.getState().feeds[RUN_ID]).toBeUndefined();
    tail.resolve(page([ev(2, 'run.changed', { state: 'execution' })]));
    await pending;
    // 尾页被丢弃：时间线没有以「只有尾页、缺少前缀」的形态复活
    expect(useRunInsightsStore.getState().feeds[RUN_ID]).toBeUndefined();

    fake.ipc.runEventsPage.mockResolvedValueOnce(page([ev(1, 'run.started'), ev(2, 'run.changed', { state: 'execution' })]));
    await loadRunEvents(RUN_ID);
    expect(fake.ipc.runEventsPage).toHaveBeenLastCalledWith({ runId: RUN_ID, afterSeq: 0, limit: 200 });
    const reloaded = useRunInsightsStore.getState().feeds[RUN_ID];
    expect(reloaded?.events.map((item) => item.seq)).toEqual([1, 2]);
    expect(reloaded?.loaded).toBe(true);
  });

  it('读取在途且已排队「结束后再拉一次」时被 LRU 淘汰：在途请求收尾不复活时间线，也不自行重读', async () => {
    const live = run({ state: 'execution' });
    const first = deferred<ReturnType<typeof page>>();
    fake.ipc.runEventsPage.mockImplementationOnce(() => first.promise);
    const pending = loadRunEvents(RUN_ID);
    // 在途期间又收到 orch:run：只合并为「结束后再拉一次」
    syncRunEvents({ ...live, rev: live.rev + 1 });
    const callsFor = (runId: string) =>
      fake.ipc.runEventsPage.mock.calls.filter(([req]) => (req as { runId: string }).runId === runId).length;
    expect(callsFor(RUN_ID)).toBe(1);
    // 其他运行陆续被跟踪，把 RUN_ID 挤出 LRU（未聚焦）
    for (let index = 0; index < MAX_TRACKED_RUNS; index += 1) syncRunEvents(run({ id: `queued-${index}` }));
    expect(useRunInsightsStore.getState().feeds[RUN_ID]).toBeUndefined();

    first.resolve(page([ev(1, 'run.started')]));
    await pending;
    // 收尾时排队标记已随淘汰清除：没有新的显式触发就不重读、不复活
    expect(callsFor(RUN_ID)).toBe(1);
    expect(useRunInsightsStore.getState().feeds[RUN_ID]).toBeUndefined();

    // 新的显式触发照常从首页读取
    fake.ipc.runEventsPage.mockResolvedValueOnce(page([ev(1, 'run.started'), ev(2, 'run.changed', { state: 'execution' })]));
    await loadRunEvents(RUN_ID);
    expect(fake.ipc.runEventsPage).toHaveBeenLastCalledWith({ runId: RUN_ID, afterSeq: 0, limit: 200 });
    expect(useRunInsightsStore.getState().feeds[RUN_ID]?.events.map((item) => item.seq)).toEqual([1, 2]);
  });

  it('尚未从首页读起的时间线（loaded = false）一律从 after_seq = 0 读取，不拼接不连续的前缀', async () => {
    useRunInsightsStore.setState({
      feeds: { [RUN_ID]: feed([ev(9, 'run.changed')], { cursor: 9, loaded: false, hasMore: true }) },
      order: [RUN_ID],
    });
    fake.ipc.runEventsPage.mockResolvedValueOnce(page([ev(1, 'run.started'), ev(2, 'run.changed')]));
    await loadRunEvents(RUN_ID);
    expect(fake.ipc.runEventsPage).toHaveBeenLastCalledWith({ runId: RUN_ID, afterSeq: 0, limit: 200 });
    expect(useRunInsightsStore.getState().feeds[RUN_ID]?.events.map((item) => item.seq)).toEqual([1, 2]);
  });
});

/* ───────────────────────── 隔离等级徽标 ───────────────────────── */

describe('隔离等级徽标与节点来源标签', () => {
  it('未知或缺失显示中性「未知」，绝不显示 Strong；节点只显示化名；无单字母节点徽章', () => {
    const { container } = render(
      <>
        <IsolationBadge span={span('a', { execNode: 'dev-7f3a', runner: 'asnode' })} nodes={NODES} />
        <IsolationBadge span={null} nodes={NODES} />
        <IsolationBadge span={span('b', { execNode: 'dev-unlabeled', runner: 'asnode' })} nodes={NODES} />
      </>,
    );
    const levels = screen.getAllByTestId('ri-isolation-level').map((el) => el.textContent?.replace('隔离等级', '').trim());
    expect(levels).toEqual(['未知', '未知', '未知']);
    expect(container.textContent).not.toContain('Strong');
    const nodes = screen.getAllByTestId('ri-node-label').map((el) => el.textContent);
    expect(nodes).toEqual(['远端节点 studio-mac', '节点未上报', '远端节点（未命名）']);
    expect(container.textContent).not.toContain('dev-7f3a');
    expect(container.textContent).not.toContain('dev-unlabeled');
    for (const badge of container.querySelectorAll('.pill-badge')) {
      expect(badge.textContent?.replace('隔离等级', '').trim()).not.toMatch(/^[WMC]$/);
    }
  });

  it('Weak 用警示色并附「本次以弱隔离运行（已审计）」', () => {
    render(<IsolationBadge span={span('w', { sandbox: { strength: 'Weak', ticketSha256: 'f'.repeat(64) } })} nodes={null} />);
    const level = screen.getByTestId('ri-isolation-level');
    expect(level.className).toContain('warn');
    expect(screen.getByText('本次以弱隔离运行（已审计）')).toBeTruthy();
    expect(screen.getByTestId('ri-node-label').textContent).toBe('本机');
  });

  it('node:status 的 display 含路径 / 账号 / 设备标识时不原样显示', () => {
    const unsafe = [
      ['', 'Users', 'alice', 'studio'].join('/'),
      ['C:', 'Users', 'bob'].join('\\'),
      'ops@example.com',
      'studio-dev-7f3a',
      '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      'host192.168.1.1box',
      'box C:foo',
      '\nstudio-mac',
    ];
    const { container } = render(
      <>
        {unsafe.map((display) => (
          <IsolationBadge
            key={display}
            span={span(display, { execNode: 'dev-7f3a', runner: 'asnode' })}
            nodes={[{ ...NODES[0], display }]}
          />
        ))}
      </>,
    );
    expect(screen.getAllByTestId('ri-node-label').map((el) => el.textContent)).toEqual(unsafe.map(() => '远端节点（未命名）'));
    for (const display of unsafe) expect(container.textContent).not.toContain(display);
  });
});

/* ───────────────────────── 其他会话的 span ───────────────────────── */

describe('看板 / 历史打开的运行（不属于聊天区当前会话）', () => {
  it('按需经 session_detail 读取该会话 span：显示记录的隔离等级与节点化名，不触碰聊天区 store', async () => {
    useCliStatusStore.setState({ nodes: NODES });
    const hist = run({ id: 'run-hist', sessionId: 's-hist', state: 'completed', endedAt: NOW, steps: [step(1, { state: 'done', spanId: 'span-h1' })] });
    useOrchestrationStore.getState().applyRunEvent(hist);
    fake.ipc.runEventsPage.mockResolvedValueOnce(page([ev(1, 'step.dispatched', { seq: 1, attempt: 1 })]));
    fake.ipc.sessionDetail.mockResolvedValueOnce({
      session: { id: 's-hist' },
      turns: [
        {
          id: 't-h',
          spans: [
            span('span-h1', {
              sessionId: 's-hist',
              execNode: 'dev-7f3a',
              runner: 'asnode',
              sandbox: { strength: 'Standard', ticketSha256: 'e'.repeat(64) },
            }),
            // 其他会话的 span 不收
            span('span-foreign', { sessionId: 's-other' }),
          ],
        },
      ],
    });
    const chatBefore = useChatStore.getState();
    await mountPanel('run-hist');
    await waitFor(() => expect(screen.getByTestId('ri-isolation-level').textContent).toContain('Standard'));
    expect(screen.getByTestId('ri-node-label').textContent).toBe('远端节点 studio-mac');
    expect(screen.getByTestId('ri-isolation-level').textContent).not.toContain('未知');
    expect(fake.ipc.sessionDetail).toHaveBeenCalledWith({ sessionId: 's-hist' });
    expect(fake.ipc.sessionDetail).toHaveBeenCalledTimes(1);
    expect(Object.keys(useRunInsightsStore.getState().sessionSpans['s-hist']?.spans ?? {})).toEqual(['span-h1']);
    const chatAfter = useChatStore.getState();
    expect(chatAfter.sessionId).toBe(chatBefore.sessionId);
    expect(chatAfter.latestSpans).toBe(chatBefore.latestSpans);
    expect(chatAfter.turns).toBe(chatBefore.turns);
  });

  it('会话 span 读取在途期间被重置：迟到结果丢弃，不写入缓存', async () => {
    const late = deferred<unknown>();
    fake.ipc.sessionDetail.mockImplementationOnce(() => late.promise);
    const pending = loadSessionSpans('s-late');
    await waitFor(() => expect(fake.ipc.sessionDetail).toHaveBeenCalledWith({ sessionId: 's-late' }));
    resetRunInsightsStore();
    late.resolve({ session: {}, turns: [{ spans: [span('span-late', { sessionId: 's-late' })] }] });
    await pending;
    expect(useRunInsightsStore.getState().sessionSpans['s-late']).toBeUndefined();
  });

  it('会话 span 读取在途期间被 LRU 淘汰：重新打开立即发起新的 session_detail 读取，旧请求迟到结果被丢弃', async () => {
    const stale = deferred<unknown>();
    let evictedReads = 0;
    fake.ipc.sessionDetail.mockImplementation(({ sessionId }: { sessionId: string }) => {
      if (sessionId !== 's-evicted') return Promise.resolve({ session: {}, turns: [] });
      evictedReads += 1;
      if (evictedReads === 1) return stale.promise;
      return Promise.resolve({ session: {}, turns: [{ spans: [span('span-fresh', { sessionId: 's-evicted' })] }] });
    });
    const oldRequest = loadSessionSpans('s-evicted');
    await waitFor(() => expect(evictedReads).toBe(1));
    // 其他会话陆续缓存，把 s-evicted 挤出 LRU（此时没有聚焦的运行）
    for (let index = 0; index < MAX_CACHED_SESSIONS; index += 1) void loadSessionSpans(`s-fill-${index}`);
    expect(useRunInsightsStore.getState().sessionSpans['s-evicted']).toBeUndefined();

    // 旧请求仍在途：重新打开该会话的运行，立即发起新的读取（不被已淘汰的旧请求挡住）
    const reopened = run({ id: 'run-evicted', sessionId: 's-evicted', state: 'completed', endedAt: NOW, steps: [step(1, { state: 'done', spanId: 'span-fresh' })] });
    useOrchestrationStore.getState().applyRunEvent(reopened);
    await mountPanel('run-evicted');
    await waitFor(() => expect(evictedReads).toBe(2));
    await waitFor(() => expect(useRunInsightsStore.getState().sessionSpans['s-evicted']?.status).toBe('ready'));
    expect(Object.keys(useRunInsightsStore.getState().sessionSpans['s-evicted']?.spans ?? {})).toEqual(['span-fresh']);

    // 旧请求此时才返回：代际不符，结果丢弃，不覆盖新读取
    await act(async () => {
      stale.resolve({ session: {}, turns: [{ spans: [span('span-stale', { sessionId: 's-evicted' })] }] });
      await oldRequest;
    });
    expect(Object.keys(useRunInsightsStore.getState().sessionSpans['s-evicted']?.spans ?? {})).toEqual(['span-fresh']);
    expect(useRunInsightsStore.getState().sessionSpans['s-evicted']?.status).toBe('ready');
    expect(evictedReads).toBe(2);
  });
});

/* ───────────────────────── 预算 v2 ───────────────────────── */

describe('预算 v2 仪表', () => {
  it('「成本未知」如实显示，并注明价格表版本', () => {
    render(
      <BudgetMeter
        summary={{
          dims: ['tokens', 'cost'],
          used: { tokens: 500, costNanos: 1_200_000_000, costUnknown: true },
          limits: { maxTokens: 1000, maxCostMicros: 5_000_000, warnRatio: 0.8 },
          exceededDims: ['cost'],
          pricingVersion: '2026-11',
        }}
        decisions={[]}
      />,
    );
    const cost = screen.getByTestId('ri-budget-cost');
    expect(cost.dataset.status).toBe('cost_unknown');
    expect(within(cost).getByText('成本未知')).toBeTruthy();
    expect(cost.textContent).toContain('已知部分至少 $1.20');
    expect(screen.getByTestId('ri-pricing-version').textContent).toBe('成本按价格表版本 2026-11 计算');
    const tokens = screen.getByTestId('ri-budget-tokens');
    expect(within(tokens).getByRole('meter').getAttribute('aria-valuenow')).toBe('50');
  });

  it('已解除的令牌维显示「本次不限」，成本维照常计量', () => {
    const lifted = decision({
      id: 'dec-budget',
      kind: 'budget_exceeded',
      choice: 'unlimited_this_run',
      context: JSON.stringify({ exceededDims: ['tokens'], reason: 'budget' }),
    });
    render(
      <BudgetMeter
        summary={{
          dims: ['tokens', 'cost'],
          used: { tokens: 1500, costNanos: 2_000_000_000, costUnknown: false },
          limits: { maxTokens: 1000, maxCostMicros: 5_000_000, warnRatio: 0.8 },
          exceededDims: [],
          pricingVersion: '2026-11',
        }}
        decisions={[lifted]}
      />,
    );
    expect(within(screen.getByTestId('ri-budget-tokens')).getByText('本次不限')).toBeTruthy();
    const cost = screen.getByTestId('ri-budget-cost');
    expect(cost.dataset.status).toBe('metered');
    expect(within(cost).queryByText('本次不限')).toBeNull();
    expect(cost.textContent).toContain('$2.00 / $5.00');
  });

  it('成本未知在「未设上限」与「本次不限」时同样显示，不把已知小计当作全部花费', () => {
    const used = { tokens: 100, costNanos: 3_000_000_000, costUnknown: true };
    const { unmount } = render(
      <BudgetMeter
        summary={{ dims: ['tokens', 'cost'], used, limits: { maxTokens: 1000, maxCostMicros: 0, warnRatio: 0.8 }, exceededDims: [], pricingVersion: '2026-11' }}
        decisions={[]}
      />,
    );
    const unset = screen.getByTestId('ri-budget-cost');
    expect(unset.dataset.status).toBe('unset');
    expect(unset.dataset.costUnknown).toBe('true');
    expect(screen.getByTestId('ri-budget-cost-status').textContent).toBe('成本未知 · 未设上限');
    expect(unset.textContent).toContain('已知部分至少 $3.00');
    expect(unset.textContent).not.toContain('已耗');
    unmount();

    const liftedCost = decision({
      id: 'dec-cost',
      kind: 'budget_exceeded',
      choice: 'unlimited_this_run',
      context: JSON.stringify({ exceededDims: ['cost'], reason: 'cost_unknown' }),
    });
    render(
      <BudgetMeter
        summary={{ dims: ['tokens', 'cost'], used, limits: { maxTokens: 1000, maxCostMicros: 5_000_000, warnRatio: 0.8 }, exceededDims: ['cost'], pricingVersion: '2026-11' }}
        decisions={[liftedCost]}
      />,
    );
    const lifted = screen.getByTestId('ri-budget-cost');
    expect(lifted.dataset.status).toBe('unlimited');
    expect(screen.getByTestId('ri-budget-cost-status').textContent).toBe('成本未知 · 本次不限');
    expect(lifted.textContent).toContain('已知部分至少 $3.00');
    expect(lifted.textContent).not.toContain('已耗');
  });
});

/* ───────────────────────── trace 开关 ───────────────────────── */

describe('rollout-trace 按项目开关', () => {
  it('缺省显示关闭；写入失败回滚开关状态并 Toast 提示', async () => {
    fake.ipc.traceRecordEnabledSet.mockRejectedValueOnce(new AppError('DB_ERROR', 'disk full'));
    render(<TraceToggle projectId="p-1" />);
    const toggle = screen.getByRole('switch') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByTestId('ri-trace-toggle').dataset.state).toBe('off');
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(fake.ipc.traceRecordEnabledGet).toHaveBeenCalledWith('p-1');
    expect(screen.getByText(/仅本地保存、永不上传；关闭后不再写盘/)).toBeTruthy();
    fireEvent.click(toggle);
    await waitFor(() => expect(fake.ipc.traceRecordEnabledSet).toHaveBeenCalledWith('p-1', true));
    await waitFor(() => expect(toggle.checked).toBe(false));
    expect(screen.getByTestId('ri-trace-toggle').dataset.state).toBe('off');
    expect(useToastStore.getState().toasts.some((item) => item.tone === 'error' && item.title.includes('录制开关'))).toBe(true);
  });

  it('写入成功后以后端返回值为准', async () => {
    render(<TraceToggle projectId="p-1" />);
    const toggle = screen.getByRole('switch') as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.checked).toBe(true));
    expect(screen.getByTestId('ri-trace-toggle').dataset.state).toBe('on');
  });

  const toggleEl = () => screen.getByRole('switch') as HTMLInputElement;

  it('A 写入在途 → 切到 B → A 成功：不覆盖 B 的开关，也不复位 B 自己在途写入的「保存中」', async () => {
    const writeA = deferred<boolean>();
    const writeB = deferred<boolean>();
    fake.ipc.traceRecordEnabledSet.mockImplementationOnce(() => writeA.promise).mockImplementationOnce(() => writeB.promise);
    const { rerender } = render(<TraceToggle projectId="p-A" />);
    await waitFor(() => expect(toggleEl().disabled).toBe(false));
    fireEvent.click(toggleEl());
    expect(fake.ipc.traceRecordEnabledSet).toHaveBeenLastCalledWith('p-A', true);
    expect(toggleEl().disabled).toBe(true);

    rerender(<TraceToggle projectId="p-B" />);
    await waitFor(() => expect(fake.ipc.traceRecordEnabledGet).toHaveBeenLastCalledWith('p-B'));
    await waitFor(() => expect(toggleEl().disabled).toBe(false));
    expect(toggleEl().checked).toBe(false);

    // B 发起自己的写入（在途）
    fireEvent.click(toggleEl());
    expect(fake.ipc.traceRecordEnabledSet).toHaveBeenLastCalledWith('p-B', true);
    expect(toggleEl().disabled).toBe(true);

    // A 的写入此时才成功（后端返回 false，与 B 的乐观值不同）：不得改写 B 的开关、不得复位 B 的「保存中」
    await act(async () => {
      writeA.resolve(false);
      await writeA.promise;
    });
    expect(toggleEl().checked).toBe(true);
    expect(toggleEl().disabled).toBe(true);

    await act(async () => {
      writeB.resolve(true);
      await writeB.promise;
    });
    expect(toggleEl().checked).toBe(true);
    expect(toggleEl().disabled).toBe(false);
    expect(screen.getByTestId('ri-trace-toggle').dataset.state).toBe('on');
  });

  it('A 写入在途 → 切到 B → B 在途写入开启 → A 失败：A 的回滚值（false）不落到 B 的 true 上、不复位 B 的「保存中」，也不发全局错误 Toast', async () => {
    // 两个项目读取都为关闭：A 的回滚值是 false，B 随后乐观写入 true——两者不同，回滚若误落到 B 上可直接观察到
    fake.ipc.traceRecordEnabledGet.mockResolvedValue(false);
    const writeA = deferred<boolean>();
    const writeB = deferred<boolean>();
    fake.ipc.traceRecordEnabledSet.mockImplementationOnce(() => writeA.promise).mockImplementationOnce(() => writeB.promise);
    const error = vi.spyOn(toast, 'error');
    const { rerender } = render(<TraceToggle projectId="p-A" />);
    await waitFor(() => expect(toggleEl().disabled).toBe(false));
    expect(toggleEl().checked).toBe(false);
    fireEvent.click(toggleEl());
    expect(fake.ipc.traceRecordEnabledSet).toHaveBeenLastCalledWith('p-A', true);
    expect(toggleEl().checked).toBe(true);

    rerender(<TraceToggle projectId="p-B" />);
    await waitFor(() => expect(fake.ipc.traceRecordEnabledGet).toHaveBeenLastCalledWith('p-B'));
    await waitFor(() => expect(toggleEl().disabled).toBe(false));
    expect(toggleEl().checked).toBe(false);

    // B 发起自己的写入（开启，在途）：乐观值 true ≠ A 的回滚值 false
    fireEvent.click(toggleEl());
    expect(fake.ipc.traceRecordEnabledSet).toHaveBeenLastCalledWith('p-B', true);
    expect(toggleEl().checked).toBe(true);
    expect(toggleEl().disabled).toBe(true);

    await act(async () => {
      writeA.reject(new AppError('DB_ERROR', 'disk full'));
      await writeA.promise.catch(() => undefined);
    });
    // B 仍是自己的乐观值 true（没有被回滚成 false）；B 的「保存中」不被复位；不出现任何错误 Toast
    expect(toggleEl().checked).toBe(true);
    expect(screen.getByTestId('ri-trace-toggle').dataset.state).toBe('on');
    expect(toggleEl().disabled).toBe(true);
    expect(error).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.filter((item) => item.tone === 'error')).toHaveLength(0);

    await act(async () => {
      writeB.resolve(true);
      await writeB.promise;
    });
    expect(toggleEl().checked).toBe(true);
    expect(toggleEl().disabled).toBe(false);
    expect(screen.getByTestId('ri-trace-toggle').dataset.state).toBe('on');
    expect(error).not.toHaveBeenCalled();
  });

  it('A 写入在途 → 切到 B：B 已提交、被动 effect 清理尚未执行时 A 立即失败——不发过期的错误 Toast，B 显示自己保存的 true 而非 A 的回滚值 false', async () => {
    // A 读取为关闭（回滚值 false），B 读取为开启（保存值 true）
    fake.ipc.traceRecordEnabledGet.mockImplementation((projectId: string) => Promise.resolve(projectId === 'p-B'));
    const writeA = deferred<boolean>();
    fake.ipc.traceRecordEnabledSet.mockImplementationOnce(() => writeA.promise);
    const error = vi.spyOn(toast, 'error');
    const order: string[] = [];
    const host: { switchProject: ((projectId: string) => void) | null } = { switchProject: null };

    /** 与开关同批提交的探针：布局 effect 在提交阶段（被动 effect 之前）同步触发 A 的失败；被动 effect 记录清理之后的时刻。 */
    function Probe({ projectId }: { projectId: string }) {
      useLayoutEffect(() => {
        if (projectId !== 'p-B') return;
        order.push('B 已提交');
        writeA.reject(new AppError('DB_ERROR', 'disk full'));
      }, [projectId]);
      useEffect(() => {
        if (projectId === 'p-B') order.push('B 被动 effect');
      }, [projectId]);
      return null;
    }
    function Host() {
      const [projectId, setProjectId] = useState('p-A');
      host.switchProject = setProjectId;
      return (
        <>
          <TraceToggle projectId={projectId} />
          <Probe projectId={projectId} />
        </>
      );
    }

    render(<Host />);
    await waitFor(() => expect(toggleEl().disabled).toBe(false));
    expect(toggleEl().checked).toBe(false);
    fireEvent.click(toggleEl());
    expect(fake.ipc.traceRecordEnabledSet).toHaveBeenLastCalledWith('p-A', true);
    expect(toggleEl().checked).toBe(true);
    // 组件内的 await 先于此处登记：A 的 catch / finally 先执行，随后才记录「A 失败已处理」
    const handled = writeA.promise.catch(() => {
      order.push('A 失败已处理');
    });

    // 在 act 之外以默认优先级切换项目：渲染 + 提交与被动 effect 分属两个调度任务（提交后让出），其间清空微任务队列
    const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previousActEnv = actEnv.IS_REACT_ACT_ENVIRONMENT;
    actEnv.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      if (!host.switchProject) throw new Error('Host 未挂载');
      host.switchProject('p-B');
      await handled;
      await waitFor(() => expect(order).toContain('B 被动 effect'));
      await waitFor(() => expect(toggleEl().disabled).toBe(false));
    } finally {
      actEnv.IS_REACT_ACT_ENVIRONMENT = previousActEnv;
    }

    // A 的失败恰好在 B 提交之后、被动 effect（含旧 effect 的清理）之前被处理
    expect(order).toEqual(['B 已提交', 'A 失败已处理', 'B 被动 effect']);
    expect(error).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.filter((item) => item.tone === 'error')).toHaveLength(0);
    // B 显示自己保存的 true，没有被 A 的回滚值 false 覆盖
    expect(fake.ipc.traceRecordEnabledGet).toHaveBeenLastCalledWith('p-B');
    expect(toggleEl().checked).toBe(true);
    expect(screen.getByTestId('ri-trace-toggle').dataset.state).toBe('on');
  });

  it('A 写入在途 → 切到 B 时替换（卸载）开关实例：B 已提交、被动 effect 清理尚未执行时 A 立即失败——不发过期的错误 Toast', async () => {
    fake.ipc.traceRecordEnabledGet.mockImplementation((projectId: string) => Promise.resolve(projectId === 'p-B'));
    const writeA = deferred<boolean>();
    fake.ipc.traceRecordEnabledSet.mockImplementationOnce(() => writeA.promise);
    const error = vi.spyOn(toast, 'error');
    const order: string[] = [];
    const host: { switchProject: ((projectId: string) => void) | null } = { switchProject: null };

    /** 布局 effect 在提交阶段（旧实例被动清理之前）同步触发 A 的失败；被动 effect 记录被动清理之后的时刻。 */
    function Probe({ projectId }: { projectId: string }) {
      useLayoutEffect(() => {
        if (projectId !== 'p-B') return;
        order.push('B 已提交');
        writeA.reject(new AppError('DB_ERROR', 'disk full'));
      }, [projectId]);
      useEffect(() => {
        if (projectId === 'p-B') order.push('B 被动 effect');
      }, [projectId]);
      return null;
    }
    function Host() {
      const [projectId, setProjectId] = useState('p-A');
      host.switchProject = setProjectId;
      return (
        <>
          {/* key 随项目变化：切换项目时卸载 A 的开关实例、挂载新的 B 实例 */}
          <TraceToggle key={projectId} projectId={projectId} />
          <Probe projectId={projectId} />
        </>
      );
    }

    render(<Host />);
    await waitFor(() => expect(toggleEl().disabled).toBe(false));
    fireEvent.click(toggleEl());
    expect(fake.ipc.traceRecordEnabledSet).toHaveBeenLastCalledWith('p-A', true);
    const handled = writeA.promise.catch(() => {
      order.push('A 失败已处理');
    });

    // 在 act 之外以默认优先级切换：提交与被动 effect 分属两个调度任务，其间清空微任务队列
    const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previousActEnv = actEnv.IS_REACT_ACT_ENVIRONMENT;
    actEnv.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      if (!host.switchProject) throw new Error('Host 未挂载');
      host.switchProject('p-B');
      await handled;
      await waitFor(() => expect(order).toContain('B 被动 effect'));
      await waitFor(() => expect(toggleEl().disabled).toBe(false));
    } finally {
      actEnv.IS_REACT_ACT_ENVIRONMENT = previousActEnv;
    }

    // A 的失败恰好在 B 提交（A 实例已卸载）之后、被动 effect 清理之前被处理
    expect(order).toEqual(['B 已提交', 'A 失败已处理', 'B 被动 effect']);
    expect(error).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.filter((item) => item.tone === 'error')).toHaveLength(0);
    expect(toggleEl().checked).toBe(true);
  });

  it('写入在途时卸载 → 写入失败：静默结束，不发全局错误 Toast', async () => {
    const write = deferred<boolean>();
    fake.ipc.traceRecordEnabledSet.mockImplementationOnce(() => write.promise);
    const error = vi.spyOn(toast, 'error');
    const { unmount } = render(<TraceToggle projectId="p-A" />);
    await waitFor(() => expect(toggleEl().disabled).toBe(false));
    fireEvent.click(toggleEl());
    expect(fake.ipc.traceRecordEnabledSet).toHaveBeenLastCalledWith('p-A', true);
    unmount();
    await act(async () => {
      write.reject(new AppError('DB_ERROR', 'disk full'));
      await write.promise.catch(() => undefined);
    });
    expect(error).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.filter((item) => item.tone === 'error')).toHaveLength(0);
  });
});

/* ───────────────────────── 等待并续跑 ───────────────────────── */

describe('运行页「等待并续跑」', () => {
  /** 停泊夹具：步骤 #1 仍停在决策锚定的 span-1 上（pending）。 */
  const parked = (overrides: Partial<OrchestrationRunView> = {}) =>
    run({ rev: 7, steps: [step(1, { state: 'pending', spanId: 'span-1' })], decisions: [decision()], ...overrides });
  /** 续跑成功后的快照：步骤 #1 换了新 span 并进入 running。 */
  const redispatched = () => parked({ rev: 8, steps: [step(1, { state: 'running', spanId: 'span-1b', startedAt: NOW })] });
  const reopenedSnapshot = (extra: DecisionView[] = []) =>
    parked({
      rev: 8,
      state: 'awaiting_decision',
      decisions: [decision(), decision({ id: 'dec-reopen', state: 'pending', choice: null, resolvedAt: null }), ...extra],
    });

  function mount() {
    useOrchestrationStore.getState().applyRunEvent(parked());
    render(<WaitAndResume run={parked()} decision={decision()} />);
    return screen.getByTestId('ri-wait-resume-trigger');
  }

  it('已续跑：返回快照版本前进且无为本目标重开的待决卡', async () => {
    fake.ipc.orchWaitAndResume.mockResolvedValueOnce(redispatched());
    fireEvent.click(mount());
    const result = await screen.findByTestId('ri-wait-resume-result');
    expect(result.dataset.outcome).toBe('resumed');
    expect(result.textContent).toContain('已续跑');
    expect(useOrchestrationStore.getState().runs[RUN_ID].rev).toBe(8);
  });

  it('探测失败仍停泊：返回触发前的快照', async () => {
    fake.ipc.orchWaitAndResume.mockResolvedValueOnce(parked());
    fireEvent.click(mount());
    expect((await screen.findByTestId('ri-wait-resume-result')).dataset.outcome).toBe('parked');
  });

  it('被拒绝：续跑策略无法识别，为同一锚点重开待决卡', async () => {
    fake.ipc.orchWaitAndResume.mockResolvedValueOnce(reopenedSnapshot());
    fireEvent.click(mount());
    const result = await screen.findByTestId('ri-wait-resume-result');
    expect(result.dataset.outcome).toBe('reopened');
    expect(result.textContent).toContain('待决卡已重新打开');
  });

  it('其他位置无关的待决卡不会把成功续跑误判为「被拒绝」', async () => {
    const unrelated = decision({ id: 'dec-other', kind: 'step_failure', state: 'pending', choice: null, stepId: 'step-5', anchorSpanId: 'span-5' });
    fake.ipc.orchWaitAndResume.mockResolvedValueOnce({ ...redispatched(), state: 'awaiting_decision', decisions: [decision(), unrelated] });
    fireEvent.click(mount());
    expect((await screen.findByTestId('ri-wait-resume-result')).dataset.outcome).toBe('resumed');
  });

  it('每次点击新生成 requestId；可重试失败的「重试」复用同一 requestId；不自动重试', async () => {
    fake.ipc.orchWaitAndResume
      .mockResolvedValueOnce(parked())
      .mockRejectedValueOnce(new AppError('CLIENT_IPC_UNAVAILABLE', 'offline', { retryable: true }))
      .mockResolvedValueOnce(parked());
    const trigger = mount();
    fireEvent.click(trigger);
    await screen.findByTestId('ri-wait-resume-result');
    fireEvent.click(trigger);
    await screen.findByTestId('ri-wait-resume-error');
    expect(fake.ipc.orchWaitAndResume).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByTestId('ri-wait-resume-retry'));
    await screen.findByTestId('ri-wait-resume-result');
    const ids = fake.ipc.orchWaitAndResume.mock.calls.map(([req]) => (req as { requestId: string }).requestId);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[2]).toBe(ids[1]);
    expect(fake.ipc.orchWaitAndResume).toHaveBeenCalledTimes(3);
  });

  it('不可重试的拒绝（DECISION_STALE）如实显示且不提供复用重试', async () => {
    fake.ipc.orchWaitAndResume.mockRejectedValueOnce(new AppError('DECISION_STALE', 'Run is not waiting to resume'));
    fireEvent.click(mount());
    const error = await screen.findByTestId('ri-wait-resume-error');
    expect(error.dataset.code).toBe('DECISION_STALE');
    expect(screen.queryByTestId('ri-wait-resume-retry')).toBeNull();
    await waitFor(() => expect(fake.ipc.orchGet).toHaveBeenCalledWith({ runId: RUN_ID }));
  });

  it('侧栏：只在目标仍停泊时提供触发；目标已重新派发时不显示', async () => {
    useOrchestrationStore.getState().applyRunEvent(redispatched());
    await mountPanel();
    expect(screen.queryByTestId('ri-wait-resume')).toBeNull();
  });

  it('侧栏：返回快照重开待决卡后不立即卸载，保留显示「被拒绝」结果直到用户关闭', async () => {
    useOrchestrationStore.getState().applyRunEvent(parked());
    fake.ipc.orchWaitAndResume.mockResolvedValueOnce(reopenedSnapshot());
    await mountPanel();
    fireEvent.click(await screen.findByTestId('ri-wait-resume-trigger'));
    const result = await screen.findByTestId('ri-wait-resume-result');
    expect(result.dataset.outcome).toBe('reopened');
    // 快照已写回：运行等待决策，目标不再可触发，但结果仍在
    expect(useOrchestrationStore.getState().runs[RUN_ID].state).toBe('awaiting_decision');
    expect(screen.getByTestId('ri-wait-resume').dataset.eligible).toBe('false');
    expect(screen.queryByTestId('ri-wait-resume-trigger')).toBeNull();
    fireEvent.click(screen.getByTestId('ri-wait-resume-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('ri-wait-resume')).toBeNull());
  });

  it('侧栏：续跑成功（步骤已重新派发）后仍显示「已续跑」结果', async () => {
    useOrchestrationStore.getState().applyRunEvent(parked());
    fake.ipc.orchWaitAndResume.mockResolvedValueOnce(redispatched());
    await mountPanel();
    fireEvent.click(await screen.findByTestId('ri-wait-resume-trigger'));
    expect((await screen.findByTestId('ri-wait-resume-result')).dataset.outcome).toBe('resumed');
    expect(screen.queryByTestId('ri-wait-resume-trigger')).toBeNull();
  });
});

/* ───────────────────────── 切流 Toast ───────────────────────── */

describe('切流提示（orch:run 驱动的增量刷新）', () => {
  it('新增 seat.switched 在合并进 store 的同一同步块内发出 Toast，并在时间线顶部保留事件条', async () => {
    const live = run({ state: 'execution' });
    useOrchestrationStore.getState().applyRunEvent(live);
    fake.ipc.runEventsPage.mockResolvedValueOnce(
      page([
        ev(1, 'step.failed', { seq: 1, attempt: 1, failure_class: 'rate_limited' }),
        ev(2, 'seat.switched', { fromProvider: 'openai', toProvider: 'anthropic', latency_ms: 1800 }),
      ]),
    );
    let mergedWithToast: boolean | null = null;
    const off = useRunInsightsStore.subscribe((state) => {
      if (mergedWithToast === null && state.feeds[RUN_ID]?.events.some((item) => item.kind === 'seat.switched')) {
        // 订阅回调在合并时同步触发：此时 Toast 尚未发出；随后同一同步块内立即发出
        queueMicrotask(() => {
          mergedWithToast = useToastStore.getState().toasts.some((item) => item.title === SEAT_SWITCH_TOAST_TITLE);
        });
      }
    });
    syncRunEvents(live);
    await waitFor(() => expect(useToastStore.getState().toasts.some((item) => item.title === SEAT_SWITCH_TOAST_TITLE)).toBe(true));
    await waitFor(() => expect(mergedWithToast).toBe(true));
    off();
    const toastItem = useToastStore.getState().toasts.find((item) => item.title === SEAT_SWITCH_TOAST_TITLE);
    expect(toastItem?.message).toContain('OpenAI → Anthropic');
    expect(toastItem?.message).toContain('原因：限流（来源：步骤失败记录）');
    expect(toastItem?.action?.label).toBe('查看时间线');
    expect(fake.ipc.runEventsPage).toHaveBeenCalledWith({ runId: RUN_ID, afterSeq: 0, limit: 200 });

    function Harness() {
      const current = useRunInsightsStore((state) => state.feeds[RUN_ID]);
      return <RunTimeline runId={RUN_ID} run={live} feed={current} spans={{}} nodes={null} />;
    }
    render(<Harness />);
    expect(within(screen.getByTestId('ri-switches')).getByTestId('ri-switch-seats').textContent).toBe('OpenAI → Anthropic');
  });

  it('多次切流遵守 TOAST_MAX；应用启动前发生的切流只进事件条、不弹 Toast；同一 seq 只通知一次', async () => {
    const live = run({ state: 'execution' });
    useOrchestrationStore.getState().applyRunEvent(live);
    const historic = ev(1, 'seat.switched', { fromProvider: 'openai', toProvider: 'google' }, performance.timeOrigin - 60_000);
    const fresh = Array.from({ length: 6 }, (_, index) => ev(index + 2, 'seat.switched', { fromProvider: 'openai', toProvider: 'mistral' }));
    // 6 条正文相同的切流会被 Toast 去重为一条；这里给每条不同的用时，验证上限而不是去重
    fresh.forEach((item, index) => (item.summary.latency_ms = 1000 + index * 100));
    fake.ipc.runEventsPage.mockResolvedValueOnce(page([historic, ...fresh]));
    syncRunEvents(live);
    await waitFor(() => expect(useRunInsightsStore.getState().feeds[RUN_ID]?.events).toHaveLength(7));
    const toasts = useToastStore.getState().toasts.filter((item) => item.title === SEAT_SWITCH_TOAST_TITLE);
    expect(toasts.length).toBe(TOAST_MAX);
    expect(toasts.some((item) => item.message?.includes('Google'))).toBe(false);
    useToastStore.getState().clear();
    fake.ipc.runEventsPage.mockResolvedValueOnce(page([]));
    syncRunEvents({ ...live, rev: live.rev + 1 });
    await waitFor(() => expect(fake.ipc.runEventsPage).toHaveBeenCalledTimes(2));
    expect(fake.ipc.runEventsPage).toHaveBeenLastCalledWith({ runId: RUN_ID, afterSeq: 7, limit: 200 });
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('应用启动前发生的切流被直接抑制：toast.info 从未被调用（不是被 TOAST_MAX 挤掉）', async () => {
    const info = vi.spyOn(toast, 'info');
    const live = run({ state: 'execution' });
    useOrchestrationStore.getState().applyRunEvent(live);
    fake.ipc.runEventsPage.mockResolvedValueOnce(page([switchEvent(1, performance.timeOrigin - 60_000)]));
    syncRunEvents(live);
    await waitFor(() => expect(useRunInsightsStore.getState().feeds[RUN_ID]?.events).toHaveLength(1));
    expect(info).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toHaveLength(0);
    // 时间线顶部事件条仍保留该切流
    function Harness() {
      const current = useRunInsightsStore((state) => state.feeds[RUN_ID]);
      return <RunTimeline runId={RUN_ID} run={live} feed={current} spans={{}} nodes={null} />;
    }
    render(<Harness />);
    expect(screen.getByTestId('ri-switches').querySelectorAll('.ri-switch')).toHaveLength(1);
  });

  it('同一事件键只提示一次：重复投递同一 seq、时间线被淘汰后从首页重读，都不会再次提示', async () => {
    const info = vi.spyOn(toast, 'info');
    const live = run({ state: 'execution' });
    useOrchestrationStore.getState().applyRunEvent(live);
    const failed = ev(1, 'step.failed', { seq: 1, attempt: 1, failure_class: 'quota_exhausted' });
    fake.ipc.runEventsPage.mockResolvedValueOnce(page([failed, switchEvent(2)]));
    syncRunEvents(live);
    await waitFor(() => expect(info).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(useRunInsightsStore.getState().feeds[RUN_ID]?.loading).toBe(false));

    // 后端重复投递同一 seq（例如乱序重放）：按 seq 去重，不再提示
    fake.ipc.runEventsPage.mockResolvedValueOnce(page([switchEvent(2)]));
    syncRunEvents({ ...live, rev: 8 });
    await waitFor(() => expect(fake.ipc.runEventsPage).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(useRunInsightsStore.getState().feeds[RUN_ID]?.loading).toBe(false));
    expect(info).toHaveBeenCalledTimes(1);

    // 时间线被 LRU 淘汰后从首页重读：同一切流不会再次提示
    for (let index = 0; index < MAX_TRACKED_RUNS; index += 1) syncRunEvents(run({ id: `evict-${index}` }));
    expect(useRunInsightsStore.getState().feeds[RUN_ID]).toBeUndefined();
    fake.ipc.runEventsPage.mockResolvedValueOnce(page([failed, switchEvent(2)]));
    await loadRunEvents(RUN_ID);
    expect(fake.ipc.runEventsPage).toHaveBeenLastCalledWith({ runId: RUN_ID, afterSeq: 0, limit: 200 });
    expect(useRunInsightsStore.getState().feeds[RUN_ID]?.events.map((item) => item.seq)).toEqual([1, 2]);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it('切流去重表有上限（每个 run 只占一个高水位，LRU 淘汰）；重置时清空', async () => {
    fake.ipc.runEventsPage.mockImplementation(() => Promise.resolve(page([switchEvent(1, performance.timeOrigin - 1000)])));
    for (let index = 0; index < MAX_NOTIFIED_RUNS + 6; index += 1) {
      await loadRunEvents(`bulk-${index}`);
      expect(notifiedRunCount()).toBe(Math.min(index + 1, MAX_NOTIFIED_RUNS));
    }
    expect(notifiedRunCount()).toBe(MAX_NOTIFIED_RUNS);
    resetRunInsightsStore();
    expect(notifiedRunCount()).toBe(0);
  });

  it('去重命中刷新 LRU 次序：仍活跃的 run 的高水位不会先于闲置的 run 被淘汰', async () => {
    fake.ipc.runEventsPage.mockImplementation(() => Promise.resolve(page([switchEvent(1, performance.timeOrigin - 1000)])));
    for (let index = 0; index < MAX_NOTIFIED_RUNS; index += 1) await loadRunEvents(`lru-${index}`);
    expect(notifiedRunCount()).toBe(MAX_NOTIFIED_RUNS);
    expect(notifiedWatermark('lru-0')).toBe(1);
    // lru-0 再次读到同一切流（去重命中，不提示）：刷新其 LRU 次序
    await loadRunEvents('lru-0');
    // 新 run 登记：被淘汰的是最久未用的 lru-1，而不是刚命中的 lru-0
    await loadRunEvents('lru-new');
    expect(notifiedRunCount()).toBe(MAX_NOTIFIED_RUNS);
    expect(notifiedWatermark('lru-0')).toBe(1);
    expect(notifiedWatermark('lru-1')).toBeNull();
    expect(notifiedWatermark('lru-new')).toBe(1);
  });

  it('已结束且未被跟踪的历史 run 不触发读取', () => {
    syncRunEvents(run({ state: 'completed' }));
    expect(fake.ipc.runEventsPage).not.toHaveBeenCalled();
  });
});

/* ───────────────────────── 侧栏与懒视图 ───────────────────────── */

describe('运行洞察侧栏（抽屉面板，不新建路由）', () => {
  it('打开时加载独立懒块并注册面板；trace 检查与 Eval 报告按需懒加载', async () => {
    useOrchestrationStore.getState().applyRunEvent(run({ state: 'completed' }));
    fake.ipc.runEventsPage.mockResolvedValueOnce(page([ev(1, 'run.started'), ev(2, 'run.finished', { state: 'completed' })]));
    fake.ipc.traceInspect.mockResolvedValueOnce(
      [
        JSON.stringify({
          format: 'kordox-rollout/v1',
          redaction: 1,
          kordox: '0.2.0-public',
          template: { id: 'builtin-standard', sha256: 'c'.repeat(64), builtin: true },
          engine: 'standard',
          drivers: [{ id: 'codex', version: '1' }],
          modelAliases: ['gpt-codex'],
          createdAt: 0,
        }),
        JSON.stringify({ t: 'event', seq: 1, kind: 'run.started', schemaVersion: 1, payload: {} }),
      ].join('\n'),
    );
    fake.ipc.evalReportRead.mockResolvedValueOnce({
      reportId: 'latest',
      comparisonSetVersion: 'set-1',
      a: { engineKnown: true, passRate: 0.5, completedRuns: 2, passedRuns: 1, reviewRounds: 2, decisions: 1, usageEvents: 2, inputTokens: 10, outputTokens: 5, totalTokens: 15, costMicros: 7, elapsedMs: 1000, eventKinds: {}, unknownEventKinds: {}, unknownRowTypes: {}, newerSchemaEvents: 0 },
      b: null,
    });

    await mountPanel();
    expect(useUiStore.getState().drawer).toBe(RUN_INSIGHTS_PANEL);
    expect(await screen.findByText('运行结束')).toBeTruthy();
    expect(screen.getByTestId('ri-section-budget').textContent).toContain('本次运行未设置预算上限');

    fireEvent.click(screen.getByTestId('ri-trace-inspect'));
    const trace = await screen.findByTestId('ri-trace');
    expect(fake.ipc.traceInspect).toHaveBeenCalledWith('p-1', RUN_ID);
    expect(trace.textContent).toContain('builtin-standard');
    expect(trace.textContent).toContain('codex@1');

    fireEvent.click(screen.getByTestId('ri-eval-open'));
    const report = await screen.findByTestId('ri-eval');
    expect(report.textContent).toContain('50.0%（1/2）');
    expect(report.textContent).toContain('仅有 A 侧结果');
  });
});

describe('运行洞察入口按钮', () => {
  it('点击时才加载运行洞察懒块并打开侧栏面板', async () => {
    useOrchestrationStore.getState().applyRunEvent(run());
    render(<RunInsightsButton runId={RUN_ID} />);
    expect(useUiStore.getState().drawer).toBeNull();
    fireEvent.click(screen.getByTestId('ri-open'));
    await waitFor(() => expect(useUiStore.getState().drawer).toBe(RUN_INSIGHTS_PANEL));
    expect(useRunInsightsStore.getState().focusRunId).toBe(RUN_ID);
    await waitFor(() => expect(fake.ipc.runEventsPage).toHaveBeenCalledWith({ runId: RUN_ID, afterSeq: 0, limit: 200 }));
  });
});

/* ───────────────────────── 源码约束 ───────────────────────── */

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

async function readSource(rel: string): Promise<string> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const url = (await import(/* @vite-ignore */ urlSpec)) as NodeUrl;
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

describe('源码约束：零定时器 / 零轮询', () => {
  it('运行洞察与等待并续跑不使用 setInterval / setTimeout', async () => {
    const files = [
      '../RunInsightsDrawer.tsx',
      '../RunTimeline.tsx',
      '../WaitAndResume.tsx',
      '../TraceToggle.tsx',
      '../TraceInspectPanel.tsx',
      '../EvalReportView.tsx',
      '../../../state/runInsights.ts',
      '../../../state/runInsightsModel.ts',
      '../../../state/eventBridge.ts',
    ];
    for (const file of files) {
      const source = await readSource(file);
      expect(source, file).not.toMatch(/\bset(?:Interval|Timeout)\s*\(/);
    }
  });
});
