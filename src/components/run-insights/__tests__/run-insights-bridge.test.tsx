/**
 * 全局事件桥 → 运行洞察（orch:run 转发）单测。
 *
 * IPC 经 vi.mock 替换 src/ipc/client；src/ipc/events 只替换 useIpcEvent（捕获处理函数，便于直接投递负载），其余
 * （isOrchestrationRunView 等）保持原实现。覆盖：orch_get / orch_decide / orch_wait_and_resume 已先把同一版本写入编排
 * store（applyRunEvent 返回 false）时，orch:run 仍触发时间线增量刷新，不丢时间线行与切流提示；较旧版本的重复事件只按
 * 游标读取、不重复提示；非法负载不触发。
 */

import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrchestrationRunView, RunEventView } from '../../../ipc/types';
import { useGlobalEventBridge } from '../../../state/eventBridge';
import { resetOrchestrationStore, useOrchestrationStore } from '../../../state/orchestration';
import { SEAT_SWITCH_TOAST_TITLE, resetRunInsightsStore, useRunInsightsStore } from '../../../state/runInsights';
import { toast, useToastStore } from '../../../state/toast';

const fake = vi.hoisted(() => ({
  ipc: {
    runEventsPage: vi.fn(),
    orchGet: vi.fn(),
    sessionDetail: vi.fn(),
  },
  handlers: new Map<string, (data: unknown) => void>(),
}));

vi.mock('../../../ipc/client', async (importOriginal) => ({
  ipc: fake.ipc,
  createIpcScope: (await importOriginal<typeof import('../../../ipc/client')>()).createIpcScope,
  getIpcBackendEpoch: () => 0,
  subscribeIpcBackendEpoch: () => () => undefined,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

vi.mock('../../../ipc/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../ipc/events')>()),
  useIpcEvent: (event: string, handler: (data: unknown) => void, enabled = true) => {
    if (enabled) fake.handlers.set(event, handler);
  },
}));

const NOW = Date.now();
const RUN_ID = 'run-bridge';

function ev(seq: number, kind: string, summary: Record<string, unknown> = {}): RunEventView {
  return { seq, kind, schemaVersion: 1, createdAt: NOW + seq, summary };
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
    execution: 'plan_only',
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

function page(items: RunEventView[], hasMore = false) {
  return { items, nextSeq: items.at(-1)?.seq ?? 0, hasMore };
}

function emit(payload: unknown): void {
  const handler = fake.handlers.get('orch:run');
  if (!handler) throw new Error('orch:run 未订阅');
  handler(payload);
}

beforeEach(() => {
  fake.handlers.clear();
  resetOrchestrationStore();
  resetRunInsightsStore();
  useToastStore.getState().clear();
  fake.ipc.runEventsPage.mockResolvedValue(page([]));
  fake.ipc.sessionDetail.mockResolvedValue({ session: {}, turns: [] });
  renderHook(() => useGlobalEventBridge(true));
});

afterEach(() => {
  cleanup();
});

describe('orch:run → 运行洞察（与编排 store 是否接受无关）', () => {
  it('同一版本已由命令返回值写入编排 store（applyRunEvent 返回 false）时仍刷新时间线，切流提示不丢', async () => {
    const info = vi.spyOn(toast, 'info');
    const live = run({ rev: 7 });
    // 模拟 orch_get / orch_decide / orch_wait_and_resume 已先把同一版本写入编排 store
    expect(useOrchestrationStore.getState().applyRunEvent(live)).toBe(true);
    expect(useOrchestrationStore.getState().applyRunEvent(live)).toBe(false);
    fake.ipc.runEventsPage.mockResolvedValueOnce(
      page([
        ev(1, 'step.failed', { failure_class: 'rate_limited' }),
        ev(2, 'step.failed', { seq: 1, attempt: 1 }),
        ev(3, 'seat.switched', { fromProvider: 'openai', toProvider: 'anthropic', latency_ms: 1500 }),
      ]),
    );
    emit(live);
    await waitFor(() => expect(fake.ipc.runEventsPage).toHaveBeenCalledWith({ runId: RUN_ID, afterSeq: 0, limit: 200 }));
    await waitFor(() => expect(useRunInsightsStore.getState().feeds[RUN_ID]?.events.map((item) => item.seq)).toEqual([1, 2, 3]));
    expect(info).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().toasts.find((item) => item.title === SEAT_SWITCH_TOAST_TITLE)?.message).toContain('原因：限流');
    // 编排 store 版本未被回退或重复写入
    expect(useOrchestrationStore.getState().runs[RUN_ID].rev).toBe(7);
  });

  it('较旧版本的重复事件也只按游标读取之后的行，不重复提示', async () => {
    const info = vi.spyOn(toast, 'info');
    useOrchestrationStore.getState().applyRunEvent(run({ rev: 9 }));
    fake.ipc.runEventsPage.mockResolvedValueOnce(page([ev(1, 'seat.switched', { fromProvider: 'openai', toProvider: 'google' })]));
    emit(run({ rev: 9 }));
    await waitFor(() => expect(info).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(useRunInsightsStore.getState().feeds[RUN_ID]?.loading).toBe(false));
    fake.ipc.runEventsPage.mockResolvedValueOnce(page([ev(1, 'seat.switched', { fromProvider: 'openai', toProvider: 'google' })]));
    emit(run({ rev: 8 }));
    await waitFor(() => expect(fake.ipc.runEventsPage).toHaveBeenCalledTimes(2));
    expect(fake.ipc.runEventsPage).toHaveBeenLastCalledWith({ runId: RUN_ID, afterSeq: 1, limit: 200 });
    await waitFor(() => expect(useRunInsightsStore.getState().feeds[RUN_ID]?.loading).toBe(false));
    expect(info).toHaveBeenCalledTimes(1);
    expect(useOrchestrationStore.getState().runs[RUN_ID].rev).toBe(9);
  });

  it('非法负载既不写入编排 store，也不触发时间线读取', async () => {
    emit({ id: RUN_ID, rev: 'x' });
    emit(null);
    await Promise.resolve();
    await import('../../../state/runInsights');
    expect(useOrchestrationStore.getState().runs[RUN_ID]).toBeUndefined();
    expect(fake.ipc.runEventsPage).not.toHaveBeenCalled();
  });
});
