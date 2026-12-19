/**
 * M2-F02 · V-06 桌面：真实宿主数据链（RQ-8 = A）——真实 DecisionCard → 'decision-card.section' 插槽 →
 * DecisionCompanionSection（经 companion 模块真实注册、懒加载）。
 *
 * - 宿主决策提交被 DECISION_STALE 拒绝且 detail 为合法 DecisionStaleDetail：组件收到的 ctx.stale 与夹具逐字段相等（原样
 *   透传的同一对象），并渲染 role="status" 的成功回执；回执文案（设备名 + 路径 + 时间）逐字断言；吊销设备附「已吊销」。
 * - ORCH_INVALID_TRANSITION（即使携带形似明细的 detail）→ ctx.stale = null，不渲染成功回执。
 * - DECISION_STALE 但 detail 形状非法 → ctx.stale = null，降级不抛错。
 * - state 为 superseded / pending / missing、或 resolved 但缺真实胜者 → 不渲染成功回执、不编造设备名或路径。
 * IPC 经 vi.mock 替换 src/ipc/client；未设定的调用一律挂起。夹具只用 demo-phone-<n>。
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionCard } from '../../components/chat/DecisionCard';
import type { DecisionStaleDetail } from '../../ipc/bindings/DecisionStaleDetail';
import type { DecisionOption, DecisionView, OrchestrationRunView, TaskCardView } from '../../ipc/types';
import { clearUiExtensionsForTest } from '../../kernel/extensions';
import type { DecisionCardSectionContext } from '../../kernel/slotContexts';
import { resetKernelModulesStore, useKernelModulesStore } from '../../state/kernelModules';
import { resetOrchestrationStore, useOrchestrationStore } from '../../state/orchestration';
import { resetWorkspaceStore } from '../../state/projects';
import { useToastStore } from '../../state/toast';
import { register } from './register';

const fake = vi.hoisted(() => {
  const fns: Record<string, ReturnType<typeof vi.fn>> = {};
  const ipc = new Proxy(fns, {
    get(target, key: string) {
      if (!(key in target)) target[key] = vi.fn(() => new Promise(() => undefined));
      return target[key];
    },
  });
  /** DecisionCompanionSection 每次渲染收到的 ctx（经下方包装记录，组件本体仍是真实实现）。 */
  const seen: DecisionCardSectionContext[] = [];
  return { fns, ipc, seen };
});

vi.mock('../../ipc/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ipc/client')>()),
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

vi.mock('./DecisionCompanionSection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./DecisionCompanionSection')>();
  const { createElement } = await import('react');
  const Real = actual.default;
  function RecordingSection(props: Parameters<typeof Real>[0]) {
    fake.seen.push(props.ctx);
    return createElement(Real, props);
  }
  return { ...actual, default: RecordingSection };
});

/* ───────────────────────── 夹具 ───────────────────────── */

const PROJECT_ID = 'p-v06';
const RUN_ID = 'run-v06';
const LAZY = { timeout: 5000 } as const;
/** 本地时间 2026-12-14 10:07（回执按本地 HH:mm 显示）。 */
const RESOLVED_AT = new Date(2026, 11, 14, 10, 7, 12).getTime();
const T0 = RESOLVED_AT - 3_600_000;

const COMPANION_WIN: DecisionStaleDetail = {
  state: 'resolved',
  currentRev: 2,
  actorChannel: 'companion_relay',
  actorDeviceId: 'demo-phone-1-id',
  actorDeviceName: 'demo-phone-1',
  actorDeviceRevoked: false,
  actorPath: 'relay',
  resolvedAt: RESOLVED_AT,
  choice: 'stop',
};

function option(choice: DecisionOption['choice'], label: string, recommended = false): DecisionOption {
  return { choice, label, recommended, requiresConfirm: false, disabledReason: null };
}

function card(): TaskCardView {
  return {
    id: 'card-1',
    cardKey: 'TC-01',
    seq: 1,
    revision: 1,
    title: '跨端回执',
    goal: '验证决策卡补充信息',
    writeScope: ['docs/'],
    acceptance: ['回执来自服务端明细'],
    dependsOn: [],
    effortHint: 'high',
    stage: 'r2_result',
    r2Result: 'returned',
    r2Note: null,
    execState: 'pending',
    attempts: 0,
    r3Limit: 2,
    r3ExtraRounds: 0,
    outputs: [],
    updatedAt: T0,
    rev: 1,
  };
}

function decision(patch: Partial<DecisionView> = {}): DecisionView {
  return {
    id: 'dec-v06',
    kind: 'd4_taskcard_dispute',
    state: 'pending',
    taskCardId: 'card-1',
    stepId: null,
    anchorSpanId: null,
    title: '确认下一步',
    context: '验收条件没有覆盖重载场景。',
    options: [option('revise_once', '修订一次', true), option('stop', '停止编排')],
    choice: null,
    note: null,
    createdAt: T0,
    resolvedAt: null,
    rev: 1,
    ...patch,
  };
}

function run(rev: number, patch: Partial<DecisionView> = {}): OrchestrationRunView {
  return {
    id: RUN_ID,
    sessionId: 's-v06',
    turnId: 't-v06',
    projectId: PROJECT_ID,
    state: 'awaiting_decision',
    resumeState: 'assign_tasks',
    mode: 'auto',
    execution: 'sandbox',
    writeIsolation: 'write_lock',
    triage: { level: 'L3', scoreX10: 80, reasons: ['跨模块改动'], band: 'clear', llmReviewed: false, llmSpanId: null },
    route: [],
    routeAdjustments: [],
    smdp: null,
    review: { master: true, r1: true, r2: true, r3: true, r3Limit: 2 },
    aliasesRevision: 'rev-1',
    steps: [],
    taskCards: [card()],
    reviews: [],
    decisions: [decision(patch)],
    summarySpanId: null,
    replanCount: 0,
    queuedDecisionCount: 0,
    createdAt: T0,
    updatedAt: T0,
    endedAt: null,
    errorCode: null,
    errorMessage: null,
    rev,
  };
}

function rejection(code: string, detail: unknown) {
  return { code, message: 'Decision ID or revision is stale', retryable: false, detail };
}

function Harness() {
  const current = useOrchestrationStore((state) => state.runs[RUN_ID]);
  if (!current) return null;
  return <DecisionCard run={current} decision={current.decisions[0]} card={current.taskCards[0] ?? null} />;
}

function lastCtx(): DecisionCardSectionContext {
  const ctx = fake.seen.at(-1);
  if (!ctx) throw new Error('DecisionCompanionSection 尚未渲染');
  return ctx;
}

/** 渲染真实宿主，等插槽懒加载出本模块组件后提交「修订一次」，令宿主收到 code + detail 的拒绝。 */
async function rejectWith(code: string, detail: unknown, refreshed: Partial<DecisionView> = { rev: 2 }): Promise<void> {
  useOrchestrationStore.getState().applyRunEvent(run(5));
  fake.ipc.orchDecide.mockRejectedValueOnce(rejection(code, detail));
  fake.ipc.orchGet.mockResolvedValueOnce(run(6, refreshed));
  render(<Harness />);
  await waitFor(() => expect(fake.seen.length).toBeGreaterThan(0), LAZY);
  expect(lastCtx().stale).toBeNull();
  const revise = screen.getByRole('button', { name: /修订一次/ }) as HTMLButtonElement;
  await waitFor(() => expect(revise.disabled).toBe(false));
  fireEvent.click(revise);
  await screen.findByTestId('decision-stale');
  await waitFor(() => expect(fake.ipc.orchGet).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(useToastStore.getState().toasts.some((item) => item.code === code)).toBe(true));
}

beforeEach(() => {
  for (const key of Object.keys(fake.fns)) delete fake.fns[key];
  fake.seen.length = 0;
  clearUiExtensionsForTest();
  resetKernelModulesStore();
  resetOrchestrationStore();
  resetWorkspaceStore();
  useToastStore.getState().clear();
  useKernelModulesStore.setState({ status: 'ready', enabledModules: ['companion'] });
  register();
});

afterEach(() => {
  cleanup();
  clearUiExtensionsForTest();
  resetKernelModulesStore();
  resetOrchestrationStore();
  resetWorkspaceStore();
  useToastStore.getState().clear();
});

describe('V-06 桌面 · 真实宿主 DecisionCard → 插槽 → DecisionCompanionSection', () => {
  it('DECISION_STALE + Companion 胜出（经中继）→ 组件收到逐字段相等、原样透传的 ctx.stale，渲染成功回执', async () => {
    await rejectWith('DECISION_STALE', COMPANION_WIN, { state: 'resolved', choice: 'stop', resolvedAt: RESOLVED_AT, rev: 2 });
    const receipt = await screen.findByTestId('dc-companion-receipt', {}, LAZY);

    const stale = lastCtx().stale;
    expect(stale).toBe(COMPANION_WIN);
    expect(Object.keys(stale ?? {}).sort()).toEqual(Object.keys(COMPANION_WIN).sort());
    for (const key of Object.keys(COMPANION_WIN) as (keyof DecisionStaleDetail)[]) {
      expect(stale?.[key]).toBe(COMPANION_WIN[key]);
    }
    expect(lastCtx()).toMatchObject({ projectId: PROJECT_ID, runId: RUN_ID, taskCardId: 'card-1' });

    // 回执：role="status" 成功样式，设备名 + 路径 + 时间三者非空且文案逐字一致
    expect(receipt.getAttribute('role')).toBe('status');
    expect(receipt.className).toBe('verify-badge tone-ok');
    expect(receipt.className).not.toMatch(/err|error|alert/);
    expect(receipt.closest('[data-slot="decision-card.section"]')).not.toBeNull();
    expect(screen.getByTestId('dc-companion-receipt-text').textContent).toBe('已在 demo-phone-1（中继）于 10:07 处理');
    expect(receipt.textContent).toContain('处理结果：停止编排');
    expect(screen.queryByTestId('dc-companion-revoked')).toBeNull();
  });

  it('Companion 胜出（LAN）且设备已吊销 → 回执附「已吊销」标记', async () => {
    const revoked: DecisionStaleDetail = { ...COMPANION_WIN, actorChannel: 'companion_direct', actorPath: 'lan', actorDeviceRevoked: true };
    await rejectWith('DECISION_STALE', revoked);
    await screen.findByTestId('dc-companion-receipt', {}, LAZY);
    expect(lastCtx().stale).toBe(revoked);
    expect(screen.getByTestId('dc-companion-receipt-text').textContent).toBe('已在 demo-phone-1（LAN）于 10:07 处理');
    expect(screen.getByTestId('dc-companion-revoked').textContent).toBe('已吊销');
  });

  it('桌面胜出 → 回执显示桌面端、无路径括注', async () => {
    const desktop: DecisionStaleDetail = {
      ...COMPANION_WIN,
      actorChannel: 'desktop',
      actorDeviceId: null,
      actorDeviceName: null,
      actorPath: 'desktop',
    };
    await rejectWith('DECISION_STALE', desktop);
    await screen.findByTestId('dc-companion-receipt', {}, LAZY);
    expect(lastCtx().stale).toBe(desktop);
    expect(screen.getByTestId('dc-companion-receipt-text').textContent).toBe('已在 桌面端 于 10:07 处理');
  });

  it('可空字段为 null（设备名缺失、经 Tailnet）→ 降级为设备 ID，不抛错', async () => {
    const partial: DecisionStaleDetail = { ...COMPANION_WIN, actorDeviceName: null, actorDeviceId: 'demo-phone-2', actorPath: 'tailnet' };
    await rejectWith('DECISION_STALE', partial);
    await screen.findByTestId('dc-companion-receipt', {}, LAZY);
    expect(screen.getByTestId('dc-companion-receipt-text').textContent).toBe('已在 设备 demo-phone-2（Tailnet）于 10:07 处理');
  });

  it('ORCH_INVALID_TRANSITION 即使携带形似的九字段明细 → ctx.stale = null，不渲染成功回执', async () => {
    await rejectWith('ORCH_INVALID_TRANSITION', { ...COMPANION_WIN });
    await waitFor(() => expect(fake.seen.length).toBeGreaterThan(1));
    expect(lastCtx().stale).toBeNull();
    expect(screen.queryByTestId('dc-companion-receipt')).toBeNull();
    expect(screen.queryByTestId('dc-companion')).toBeNull();
    // 宿主自身的过期提示照常
    expect(screen.getByTestId('decision-stale')).toBeTruthy();
  });

  it.each<[string, unknown]>([
    ['缺少字段', Object.fromEntries(Object.entries(COMPANION_WIN).filter(([key]) => key !== 'choice'))],
    ['多出字段', { ...COMPANION_WIN, extra: 1 }],
    ['state 不在枚举内', { ...COMPANION_WIN, state: 'won' }],
    ['没有明细', undefined],
  ])('DECISION_STALE 但 detail 形状非法（%s）→ ctx.stale = null，降级不抛错、不渲染成功回执', async (_label, detail) => {
    await rejectWith('DECISION_STALE', detail);
    await waitFor(() => expect(fake.seen.length).toBeGreaterThan(1));
    expect(lastCtx().stale).toBeNull();
    expect(screen.queryByTestId('dc-companion-receipt')).toBeNull();
  });

  it.each<[string, DecisionStaleDetail]>([
    ['superseded', { ...COMPANION_WIN, state: 'superseded' }],
    ['pending', { ...COMPANION_WIN, state: 'pending' }],
    ['missing', { ...COMPANION_WIN, state: 'missing' }],
    ['resolved 但 actorChannel 为 null', { ...COMPANION_WIN, actorChannel: null }],
    ['resolved 但 resolvedAt 为 null', { ...COMPANION_WIN, resolvedAt: null }],
    ['resolved 但 choice 为 null', { ...COMPANION_WIN, choice: null }],
  ])('合法明细但没有真实胜者（%s）→ ctx.stale 原样透传，不渲染成功回执、不编造设备名或路径', async (_label, detail) => {
    await rejectWith('DECISION_STALE', detail);
    await waitFor(() => expect(lastCtx().stale).toBe(detail));
    expect(screen.queryByTestId('dc-companion-receipt')).toBeNull();
    // 本模块区段整体不渲染（宿主自身的过期提示条另有其口径，不在本卡范围）
    expect(screen.queryByTestId('dc-companion')).toBeNull();
    expect(screen.queryByRole('status', { name: /已在/ })).toBeNull();
  });
});
