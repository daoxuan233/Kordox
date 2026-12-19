/**
 * M1-F05·FIX · 宿主侧插槽 ctx 补齐（RQ-8 = A：decision-card.section 的 ctx.stale；RQ-7 = A+：merge-review.panel 的 ctx.receipt）。
 *
 * - RQ-8：真实宿主 DecisionCard → 插槽 → 测试扩展完整数据链。提交被 DECISION_STALE 拒绝且 detail 严格符合 DecisionStaleDetail
 *   九字段形状时，扩展收到的 ctx.stale 与夹具逐字段一致（且为同一对象，原样透传）；形状不符降级为 null（不抛错，先前的合法明细
 *   也被清除）；ORCH_INVALID_TRANSITION 即使携带伪造的九字段明细也恒为 null；提交成功后复位为 null。宿主自身的过期提示条与
 *   Toast 行为不变。另以纯函数用例逐项核对形状校验（只作补充，不替代宿主链用例），含数值字段的严格整数校验（currentRev
 *   = u64：负数 / 小数 / 超安全整数降级；resolvedAt = Option<i64>：小数 / 超安全整数降级）。
 * - RQ-7：TaskFlowCard 走完 onMerged、审阅面板卸载后，已合入回执处仍挂载 merge-review.panel，ctx.receipt 为该次合入回执
 *   （SandboxMergeRes，同一对象），ctx.attempt / ctx.worktreeRef 为该次实际合入的执行次数与目标（非最新执行次数 + 非默认
 *   工作树的完整宿主链；重开面板切换选择不影响回执处）；重开审阅面板时 SandboxMergeReview 把「当前有效预览」返回的
 *   alreadyApplied 原样写入 ctx.receipt（无既有记录时为 null），ctx.attempt / worktreeRef 跟随当前选择；刷新预览在途或
 *   刷新失败时 ctx.receipt 为 null（不沿用旧预览），新预览抵达后换为新回执。
 *
 * IPC 经 vi.mock 替换 src/ipc/client；未设定的调用一律挂起（不触发网络或后端）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionStaleDetail } from '../../../ipc/bindings/DecisionStaleDetail';
import type { MergeReceiptView } from '../../../ipc/client';
import type {
  DecisionOption,
  DecisionView,
  OrchestrationRunView,
  ProjectWorktreeView,
  SandboxMergePreviewRes,
  SandboxMergeRes,
  SandboxOutputView,
  TaskCardView,
} from '../../../ipc/types';
import { clearUiExtensionsForTest, registerUiExtension } from '../../../kernel/extensions';
import type { DecisionCardSectionContext, MergeReviewPanelContext, SlotExtensionProps } from '../../../kernel/slotContexts';
import { resetKernelModulesStore, useKernelModulesStore } from '../../../state/kernelModules';
import { resetOrchestrationStore, useOrchestrationStore } from '../../../state/orchestration';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { useToastStore } from '../../../state/toast';
import { DecisionCard, readDecisionStaleDetail } from '../DecisionCard';
import { MERGE_REVIEW_TEXT, SandboxMergeReview } from '../SandboxMergeReview';
import { TaskFlowCard } from '../TaskFlowCard';

const fake = vi.hoisted(() => {
  const fns: Record<string, ReturnType<typeof vi.fn>> = {};
  // 未设定的 IPC 调用一律挂起；每个用例前清空，按需重新生成
  const ipc = new Proxy(fns, {
    get(target, key: string) {
      if (!(key in target)) target[key] = vi.fn(() => new Promise(() => undefined));
      return target[key];
    },
  });
  return { fns, ipc };
});

vi.mock('../../../ipc/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../ipc/client')>()),
  ipc: fake.ipc,
  invokeGuardedCommand: (_cmd: string, req: unknown, current: () => boolean) =>
    current() ? fake.ipc.sandboxMergeOutputs(req) : Promise.reject(new Error('stale view')),
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

/* ───────────────────────── 夹具 ───────────────────────── */

const T0 = Date.UTC(2026, 11, 13, 2, 0, 0);
const PROBE = 'probe';
const PROJECT_ID = 'p-fix';
const SESSION_ID = 's-fix';
const RUN_ID = 'run-fix';
/** 懒加载 chunk（审阅面板 / 回执 / 回执处插槽宿主）首帧可能挂起。 */
const LAZY_WAIT = { timeout: 5000 } as const;

const OUTPUTS: SandboxOutputView[] = [
  { relPath: 'docs/guide.md', changeKind: 'modified', inScope: true, sha256: 'a'.repeat(64), bytes: 12, attempt: 1 },
  { relPath: 'docs/notes.md', changeKind: 'added', inScope: true, sha256: 'b'.repeat(64), bytes: 8, attempt: 1 },
];

/** 合法九字段明细：已由随行设备经中继处理（真实胜者）。 */
const STALE_RESOLVED: DecisionStaleDetail = {
  state: 'resolved',
  currentRev: 2,
  actorChannel: 'companion_relay',
  actorDeviceId: 'dev-7',
  actorDeviceName: '值班手机',
  actorDeviceRevoked: false,
  actorPath: 'relay',
  resolvedAt: T0 + 60_000,
  choice: 'stop',
};

/** 合法九字段明细：决策仍待处理、仅版本变化（可空字段全部为 null）。 */
const STALE_VERSION_ONLY: DecisionStaleDetail = {
  state: 'pending',
  currentRev: 2,
  actorChannel: null,
  actorDeviceId: null,
  actorDeviceName: null,
  actorDeviceRevoked: false,
  actorPath: null,
  resolvedAt: null,
  choice: null,
};

function option(choice: DecisionOption['choice'], label: string, recommended = false, requiresConfirm = false): DecisionOption {
  return { choice, label, recommended, requiresConfirm, disabledReason: null };
}

function card(overrides: Partial<TaskCardView> = {}): TaskCardView {
  return {
    id: 'card-1',
    cardKey: 'TC-01',
    seq: 1,
    revision: 1,
    title: '宿主侧插槽补齐',
    goal: '验证插槽上下文透传',
    writeScope: ['docs/'],
    acceptance: ['扩展收到宿主下发的上下文'],
    dependsOn: [],
    effortHint: 'high',
    stage: 'dispatched',
    r2Result: 'passed',
    r2Note: null,
    execState: 'passed',
    attempts: 1,
    r3Limit: 2,
    r3ExtraRounds: 0,
    outputs: OUTPUTS,
    updatedAt: T0,
    rev: 1,
    ...overrides,
  };
}

function decision(overrides: Partial<DecisionView> = {}): DecisionView {
  return {
    id: 'dec-fix',
    kind: 'd4_taskcard_dispute',
    state: 'pending',
    taskCardId: 'card-1',
    stepId: null,
    anchorSpanId: null,
    title: 'R2 退回：确认下一步',
    context: '验收条件没有覆盖重载场景。',
    options: [option('revise_once', '修订一次', true), option('stop', '停止', false, true)],
    choice: null,
    note: null,
    createdAt: T0,
    resolvedAt: null,
    rev: 1,
    ...overrides,
  };
}

function run(overrides: Partial<OrchestrationRunView> = {}): OrchestrationRunView {
  return {
    id: RUN_ID,
    sessionId: SESSION_ID,
    turnId: 't-fix',
    projectId: PROJECT_ID,
    state: 'completed',
    resumeState: null,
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
    decisions: [],
    summarySpanId: null,
    replanCount: 0,
    queuedDecisionCount: 0,
    createdAt: T0,
    updatedAt: T0,
    endedAt: null,
    errorCode: null,
    errorMessage: null,
    rev: 1,
    ...overrides,
  };
}

/** 等待决策的运行快照（rev 递增模拟 orch_get 刷新）。 */
function decisionRun(rev: number, patch: Partial<DecisionView> = {}): OrchestrationRunView {
  return run({
    state: 'awaiting_decision',
    resumeState: 'assign_tasks',
    taskCards: [card({ stage: 'r2_result', r2Result: 'returned', execState: 'pending', attempts: 0, outputs: [] })],
    decisions: [decision(patch)],
    rev,
  });
}

function preview(overrides: Partial<SandboxMergePreviewRes> = {}): SandboxMergePreviewRes {
  return {
    outputsDigest: '1'.repeat(64),
    targetHead: 'NON_GIT',
    targetState: '2'.repeat(64),
    files: OUTPUTS,
    outOfScopePaths: [],
    nonOverridablePaths: [],
    alreadyApplied: null,
    confirm: { reason: 'sandbox_merge', digest: '3'.repeat(64) },
    ...overrides,
  };
}

function rejection(code: string, detail: unknown) {
  return { code, message: 'Decision ID or revision is stale', retryable: false, detail };
}

function toasts() {
  return useToastStore.getState().toasts;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** 已结束的非默认工作树（合入目标下拉框中可选）。 */
const TREE_2: ProjectWorktreeView = {
  id: 'wt-2',
  runId: 'run-wt-2',
  projectId: PROJECT_ID,
  path: 'D:\\worktrees\\wt-2',
  branch: 'arrangement/wt-2',
  baseSha: 'c'.repeat(40),
  runState: 'completed',
  createdAt: T0,
  discardedAt: null,
};

function appliedReceipt(mergeId: string): MergeReceiptView {
  return { mergeId, mergedFiles: ['docs/guide.md'], targetPath: 'D:\\work\\merge-fix', commitSha: null, forcedOutOfScope: [] };
}

/* ───────────────────────── 测试扩展：记录宿主下发的 ctx ───────────────────────── */

/** 每个探针节点最近一次提交时收到的 ctx（ref 回调随每次渲染更新）。 */
const ctxOf = new WeakMap<Element, object>();

function DecisionProbe({ ctx }: SlotExtensionProps<'decision-card.section'>) {
  return (
    <p
      data-testid="probe-decision"
      data-stale={ctx.stale === null ? 'null' : ctx.stale.state}
      ref={(node) => {
        if (node) ctxOf.set(node, ctx);
      }}
    />
  );
}

function MergeProbe({ ctx }: SlotExtensionProps<'merge-review.panel'>) {
  return (
    <p
      data-testid="probe-merge"
      data-receipt={ctx.receipt === null ? 'null' : ctx.receipt.mergeId}
      ref={(node) => {
        if (node) ctxOf.set(node, ctx);
      }}
    />
  );
}

function registerProbes(): void {
  const when = (ctx: { enabledModules: readonly string[] }) => ctx.enabledModules.includes(PROBE);
  registerUiExtension<DecisionCardSectionContext>({ id: 'probe.decision', module: PROBE, slot: 'decision-card.section', order: 1, when, Component: DecisionProbe });
  registerUiExtension<MergeReviewPanelContext>({ id: 'probe.merge', module: PROBE, slot: 'merge-review.panel', order: 1, when, Component: MergeProbe });
}

function ctxAt<C extends object>(node: HTMLElement): C {
  const ctx = ctxOf.get(node);
  if (!ctx) throw new Error('探针未收到 ctx');
  return ctx as C;
}

function decisionCtx(): DecisionCardSectionContext {
  return ctxAt<DecisionCardSectionContext>(screen.getByTestId('probe-decision'));
}

function DecisionHarness() {
  const current = useOrchestrationStore((state) => state.runs[RUN_ID]);
  if (!current) return null;
  return <DecisionCard run={current} decision={current.decisions[0]} card={current.taskCards[0] ?? null} />;
}

function seed(target: OrchestrationRunView): void {
  useOrchestrationStore.getState().applyRunEvent(target);
}

function reviseButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: /修订一次/ }) as HTMLButtonElement;
}

/** 点击「修订一次」并等待宿主处理完被拒结果（解除提交锁定）。 */
async function submitRevise(): Promise<void> {
  await waitFor(() => expect(reviseButton().disabled).toBe(false));
  fireEvent.click(reviseButton());
}

function confirmButton(dialog: HTMLElement): HTMLButtonElement {
  return within(dialog).getByRole('button', { name: /^(确认|重试)合入沙箱产出$/ }) as HTMLButtonElement;
}

function enabled(button: HTMLButtonElement): boolean {
  return !button.disabled && button.getAttribute('aria-disabled') !== 'true';
}

beforeEach(() => {
  for (const key of Object.keys(fake.fns)) delete fake.fns[key];
  clearUiExtensionsForTest();
  resetKernelModulesStore();
  resetOrchestrationStore();
  resetWorkspaceStore();
  useToastStore.getState().clear();
  useWorkspaceStore.setState({ activeProjectId: PROJECT_ID, activeSessionId: SESSION_ID });
  act(() => useKernelModulesStore.setState({ status: 'ready', enabledModules: [PROBE] }));
  fake.ipc.projectWorktreeList.mockResolvedValue([]);
  fake.ipc.projectWriteLockStatus.mockResolvedValue({ projectId: PROJECT_ID, activeRunId: null });
  registerProbes();
});

afterEach(() => {
  cleanup();
  clearUiExtensionsForTest();
  resetKernelModulesStore();
  resetOrchestrationStore();
  resetWorkspaceStore();
  useToastStore.getState().clear();
});

/* ───────────────────────── RQ-8 · DecisionCard → ctx.stale ───────────────────────── */

describe("RQ-8 · DecisionCard → 'decision-card.section' ctx.stale（真实宿主数据链）", () => {
  it('DECISION_STALE + 合法九字段明细 → 扩展收到逐字段一致、原样透传的 ctx.stale；宿主提示条与 Toast 不变', async () => {
    seed(decisionRun(5));
    fake.ipc.orchDecide.mockRejectedValueOnce(rejection('DECISION_STALE', STALE_RESOLVED));
    fake.ipc.orchGet.mockResolvedValueOnce(decisionRun(6, { state: 'resolved', choice: 'stop', resolvedAt: STALE_RESOLVED.resolvedAt, rev: 2 }));
    render(<DecisionHarness />);
    expect(decisionCtx().stale).toBeNull();

    await submitRevise();
    await waitFor(() => expect(decisionCtx().stale).not.toBeNull());
    const stale = decisionCtx().stale;
    // 原样透传：同一对象，键集合与每个字段都与夹具一致
    expect(stale).toBe(STALE_RESOLVED);
    expect(Object.keys(stale ?? {}).sort()).toEqual(Object.keys(STALE_RESOLVED).sort());
    for (const key of Object.keys(STALE_RESOLVED) as (keyof DecisionStaleDetail)[]) {
      expect(stale?.[key]).toBe(STALE_RESOLVED[key]);
    }
    expect(screen.getByTestId('probe-decision').dataset.stale).toBe('resolved');
    expect(decisionCtx()).toMatchObject({ projectId: PROJECT_ID, runId: RUN_ID, taskCardId: 'card-1' });
    expect(decisionCtx().decision.state).toBe('resolved');
    // 宿主自身的过期提示条与 Toast 行为不变
    expect(screen.getByTestId('decision-stale')).toBeTruthy();
    expect(toasts().some((item) => item.code === 'DECISION_STALE' && item.tone === 'warn')).toBe(true);
  });

  it.each<[string, unknown]>([
    ['缺少字段（actorDeviceRevoked）', Object.fromEntries(Object.entries(STALE_RESOLVED).filter(([key]) => key !== 'actorDeviceRevoked'))],
    ['多出未约定字段', { ...STALE_RESOLVED, extra: true }],
    ['state 不在枚举内', { ...STALE_RESOLVED, state: 'gone' }],
    ['currentRev 为负数（u64）', { ...STALE_RESOLVED, currentRev: -1 }],
    ['resolvedAt 为小数（Option<i64>）', { ...STALE_RESOLVED, resolvedAt: 0.5 }],
    ['旧版三字段明细', { actorChannel: 'desktop', actorDeviceId: 'dev-1', resolvedAt: T0 }],
    ['没有明细', undefined],
  ])('DECISION_STALE + 非法形状（%s）→ ctx.stale 降级为 null，不抛错；宿主提示照常', async (_label, detail) => {
    seed(decisionRun(5));
    fake.ipc.orchDecide.mockRejectedValueOnce(rejection('DECISION_STALE', detail));
    fake.ipc.orchGet.mockResolvedValueOnce(decisionRun(6, { rev: 2 }));
    render(<DecisionHarness />);

    await submitRevise();
    await screen.findByTestId('decision-stale');
    await waitFor(() => expect(toasts().some((item) => item.code === 'DECISION_STALE' && item.tone === 'warn')).toBe(true));
    expect(decisionCtx().stale).toBeNull();
    expect(screen.getByTestId('probe-decision').dataset.stale).toBe('null');
  });

  it('先收到合法明细、再收到形状不符的 DECISION_STALE → ctx.stale 由合法明细清回 null', async () => {
    seed(decisionRun(5));
    fake.ipc.orchDecide
      .mockRejectedValueOnce(rejection('DECISION_STALE', STALE_VERSION_ONLY))
      .mockRejectedValueOnce(rejection('DECISION_STALE', { ...STALE_VERSION_ONLY, currentRev: '3' }));
    fake.ipc.orchGet.mockResolvedValueOnce(decisionRun(6, { rev: 2 })).mockResolvedValueOnce(decisionRun(7, { rev: 3 }));
    render(<DecisionHarness />);

    await submitRevise();
    await waitFor(() => expect(decisionCtx().stale).toBe(STALE_VERSION_ONLY));

    await submitRevise();
    await waitFor(() => expect(fake.ipc.orchGet).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(decisionCtx().stale).toBeNull());
    expect(fake.ipc.orchDecide.mock.calls.map(([req]) => (req as { rev: number }).rev)).toEqual([1, 2]);
  });

  it('ORCH_INVALID_TRANSITION 即使携带伪造的九字段明细 → ctx.stale 恒为 null；宿主提示条与 Toast 照常', async () => {
    seed(decisionRun(5));
    const forged: DecisionStaleDetail = { ...STALE_RESOLVED, actorDeviceName: '伪造设备' };
    expect(readDecisionStaleDetail(forged)).toBe(forged);
    fake.ipc.orchDecide.mockRejectedValueOnce(rejection('ORCH_INVALID_TRANSITION', forged));
    fake.ipc.orchGet.mockResolvedValueOnce(decisionRun(6, { rev: 2 }));
    render(<DecisionHarness />);

    await submitRevise();
    await screen.findByTestId('decision-stale');
    await waitFor(() => expect(toasts().some((item) => item.code === 'ORCH_INVALID_TRANSITION' && item.tone === 'warn')).toBe(true));
    expect(decisionCtx().stale).toBeNull();
    expect(screen.getByTestId('probe-decision').dataset.stale).toBe('null');
  });

  it('先收到合法 DECISION_STALE 明细、再被 ORCH_INVALID_TRANSITION（伪造九字段明细）拒绝 → ctx.stale 置回 null', async () => {
    seed(decisionRun(5));
    fake.ipc.orchDecide
      .mockRejectedValueOnce(rejection('DECISION_STALE', STALE_VERSION_ONLY))
      .mockRejectedValueOnce(rejection('ORCH_INVALID_TRANSITION', { ...STALE_RESOLVED }));
    fake.ipc.orchGet.mockResolvedValueOnce(decisionRun(6, { rev: 2 })).mockResolvedValueOnce(decisionRun(7, { rev: 3 }));
    render(<DecisionHarness />);

    await submitRevise();
    await waitFor(() => expect(decisionCtx().stale).toBe(STALE_VERSION_ONLY));

    await submitRevise();
    await waitFor(() => expect(fake.ipc.orchGet).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(decisionCtx().stale).toBeNull());
    expect(toasts().some((item) => item.code === 'ORCH_INVALID_TRANSITION')).toBe(true);
  });

  it('提交成功 → ctx.stale 复位为 null（过期提示条同时撤下）', async () => {
    seed(decisionRun(5));
    fake.ipc.orchDecide
      .mockRejectedValueOnce(rejection('DECISION_STALE', STALE_VERSION_ONLY))
      .mockResolvedValueOnce(decisionRun(7, { state: 'resolved', choice: 'revise_once', resolvedAt: T0 + 90_000, rev: 3 }));
    fake.ipc.orchGet.mockResolvedValueOnce(decisionRun(6, { rev: 2 }));
    render(<DecisionHarness />);

    await submitRevise();
    await waitFor(() => expect(decisionCtx().stale).toBe(STALE_VERSION_ONLY));

    await submitRevise();
    await screen.findByTestId('decision-receipt');
    await waitFor(() => expect(decisionCtx().stale).toBeNull());
    expect(screen.queryByTestId('decision-stale')).toBeNull();
    expect(toasts().some((item) => item.tone === 'success')).toBe(true);
  });
});

describe('RQ-8 · readDecisionStaleDetail（九字段形状校验纯函数，补充用例）', () => {
  it('形状相符 → 原样返回同一对象（含可空字段全部为 null 的明细）', () => {
    expect(readDecisionStaleDetail(STALE_RESOLVED)).toBe(STALE_RESOLVED);
    expect(readDecisionStaleDetail(STALE_VERSION_ONLY)).toBe(STALE_VERSION_ONLY);
    for (const state of ['resolved', 'superseded', 'pending', 'missing'] as const) {
      const detail = { ...STALE_VERSION_ONLY, state };
      expect(readDecisionStaleDetail(detail)).toBe(detail);
    }
    for (const actorPath of ['desktop', 'lan', 'tailnet', 'relay', 'system'] as const) {
      const detail = { ...STALE_RESOLVED, actorPath };
      expect(readDecisionStaleDetail(detail)).toBe(detail);
    }
    for (const actorChannel of ['desktop', 'companion_direct', 'companion_relay', 'system'] as const) {
      const detail = { ...STALE_RESOLVED, actorChannel };
      expect(readDecisionStaleDetail(detail)).toBe(detail);
    }
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['字符串', 'stale'],
    ['数组', [STALE_RESOLVED]],
    ['空对象', {}],
    ['缺少字段（choice）', Object.fromEntries(Object.entries(STALE_RESOLVED).filter(([key]) => key !== 'choice'))],
    ['多出未约定字段', { ...STALE_RESOLVED, rev: 2 }],
    ['state 不在枚举内', { ...STALE_RESOLVED, state: 'gone' }],
    ['state 为原型链上的键', { ...STALE_RESOLVED, state: 'toString' }],
    ['state 为 null', { ...STALE_RESOLVED, state: null }],
    ['actorChannel 不在枚举内', { ...STALE_RESOLVED, actorChannel: 'companion' }],
    ['actorPath 不在枚举内', { ...STALE_RESOLVED, actorPath: 'vpn' }],
    ['currentRev 为字符串', { ...STALE_RESOLVED, currentRev: '2' }],
    ['currentRev 非有限数', { ...STALE_RESOLVED, currentRev: Number.NaN }],
    ['currentRev 为 null', { ...STALE_RESOLVED, currentRev: null }],
    ['actorDeviceId 为数字', { ...STALE_RESOLVED, actorDeviceId: 7 }],
    ['actorDeviceName 为 undefined', { ...STALE_RESOLVED, actorDeviceName: undefined }],
    ['actorDeviceRevoked 非布尔', { ...STALE_RESOLVED, actorDeviceRevoked: 'false' }],
    ['actorDeviceRevoked 为 null', { ...STALE_RESOLVED, actorDeviceRevoked: null }],
    ['resolvedAt 为字符串', { ...STALE_RESOLVED, resolvedAt: '2026-12-13' }],
    ['resolvedAt 非有限数', { ...STALE_RESOLVED, resolvedAt: Number.POSITIVE_INFINITY }],
    ['choice 为数字', { ...STALE_RESOLVED, choice: 1 }],
  ])('形状不符（%s）→ null', (_label, detail) => {
    expect(readDecisionStaleDetail(detail)).toBeNull();
  });

  it.each<[string, unknown]>([
    ['currentRev 为负数', { ...STALE_RESOLVED, currentRev: -1 }],
    ['currentRev 为小数', { ...STALE_RESOLVED, currentRev: 1.5 }],
    ['currentRev 超出安全整数（1e20）', { ...STALE_RESOLVED, currentRev: 1e20 }],
    ['currentRev 超出安全整数（2^53）', { ...STALE_RESOLVED, currentRev: Number.MAX_SAFE_INTEGER + 1 }],
    ['resolvedAt 为小数', { ...STALE_RESOLVED, resolvedAt: 0.5 }],
    ['resolvedAt 超出安全整数（1e20）', { ...STALE_RESOLVED, resolvedAt: 1e20 }],
    ['resolvedAt 低于安全整数下限', { ...STALE_RESOLVED, resolvedAt: Number.MIN_SAFE_INTEGER - 2 }],
  ])('整数校验（对齐 u64 / Option<i64>）不符（%s）→ null', (_label, detail) => {
    expect(readDecisionStaleDetail(detail)).toBeNull();
  });

  it('整数边界：currentRev 取 0 与最大安全整数、resolvedAt 取 0 与负的安全整数（i64）→ 原样返回', () => {
    for (const detail of [
      { ...STALE_VERSION_ONLY, currentRev: 0 },
      { ...STALE_VERSION_ONLY, currentRev: Number.MAX_SAFE_INTEGER },
      { ...STALE_RESOLVED, resolvedAt: 0 },
      { ...STALE_RESOLVED, resolvedAt: -1 },
    ]) {
      expect(readDecisionStaleDetail(detail)).toBe(detail);
    }
  });
});

/* ───────────────────────── RQ-7 · merge-review.panel ctx.receipt ───────────────────────── */

describe("RQ-7 · TaskFlowCard 已合入回执处的 'merge-review.panel'", () => {
  it('走完 onMerged、审阅面板卸载后，回执处仍渲染扩展；ctx.receipt 为该次 SandboxMergeRes（同一对象），worktreeRef 为 null', async () => {
    const target = run();
    const result: SandboxMergeRes = {
      mergedFiles: OUTPUTS.map(({ relPath }) => relPath),
      targetPath: 'D:\\work\\merge-fix',
      commitSha: null,
      mergeId: '0193a5b2-7c41-7d10-9e2f-4a6b8c0d1e2f',
      replayed: false,
      forcedOutOfScope: [],
    };
    fake.ipc.sandboxMergePreview.mockResolvedValue(preview());
    fake.ipc.sandboxMergeOutputs.mockResolvedValue(result);
    render(<TaskFlowCard run={target} card={target.taskCards[0]} />);
    expect(screen.queryByTestId('probe-merge')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '审阅并合入到项目…' }));
    const dialog = await screen.findByRole('alertdialog', { name: /合入沙箱产出/ }, LAZY_WAIT);
    // 审阅面板内的插槽：尚无既有合入记录
    const inPanel = await within(dialog).findByTestId('probe-merge');
    expect(ctxAt<MergeReviewPanelContext>(inPanel).receipt).toBeNull();
    expect(ctxAt<MergeReviewPanelContext>(inPanel)).toMatchObject({ attempt: 1, worktreeRef: null });
    await waitFor(() => expect(enabled(confirmButton(dialog))).toBe(true));
    fireEvent.click(confirmButton(dialog));

    await screen.findByTestId('merge-receipt', {}, LAZY_WAIT);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    const probe = await screen.findByTestId('probe-merge', {}, LAZY_WAIT);
    expect(screen.getAllByTestId('probe-merge')).toHaveLength(1);
    expect(probe.closest('[role="alertdialog"]')).toBeNull();
    expect(probe.closest('.tf-merge')).not.toBeNull();
    expect(probe.closest('[data-slot="merge-review.panel"]')).not.toBeNull();

    const ctx = ctxAt<MergeReviewPanelContext>(probe);
    expect(ctx.receipt).toBe(result);
    expect(probe.dataset.receipt).toBe(result.mergeId);
    expect(ctx).toMatchObject({ projectId: PROJECT_ID, runId: RUN_ID, cardKey: 'TC-01', taskCardId: 'card-1', attempt: 1, worktreeRef: null });
    expect(ctx.enabledModules).toEqual([PROBE]);
    expect(fake.ipc.sandboxMergeOutputs).toHaveBeenCalledTimes(1);
  });

  it('非最新执行次数 + 非默认工作树：选第 1 次合入 wt-2 → 回执处 ctx.attempt = 1、worktreeRef = wt-2、receipt 为原回执；重开面板切换选择时面板内 ctx 同步透传、回执处不变', async () => {
    const outputs: SandboxOutputView[] = [
      { relPath: 'docs/guide.md', changeKind: 'modified', inScope: true, sha256: 'd'.repeat(64), bytes: 16, attempt: 2 },
      ...OUTPUTS,
    ];
    const target = run({ taskCards: [card({ attempts: 2, outputs })] });
    const result: SandboxMergeRes = {
      mergedFiles: OUTPUTS.map(({ relPath }) => relPath),
      targetPath: TREE_2.path,
      commitSha: null,
      mergeId: '0193a5b2-7c41-7d10-9e2f-4a6b8c0d2e3f',
      replayed: false,
      forcedOutOfScope: [],
    };
    fake.ipc.projectWorktreeList.mockResolvedValue([TREE_2]);
    fake.ipc.sandboxMergePreview.mockResolvedValue(preview());
    fake.ipc.sandboxMergeOutputs.mockResolvedValue(result);
    render(<TaskFlowCard run={target} card={target.taskCards[0]} />);

    fireEvent.click(screen.getByRole('button', { name: '审阅并合入到项目…' }));
    const dialog = await screen.findByRole('alertdialog', { name: /合入沙箱产出/ }, LAZY_WAIT);
    const panelCtx = () => ctxAt<MergeReviewPanelContext>(within(dialog).getByTestId('probe-merge'));
    // 默认选择：最近有产出的第 2 次 · 项目主目录
    await waitFor(() => expect(panelCtx()).toMatchObject({ attempt: 2, worktreeRef: null }));
    await within(dialog).findByRole('option', { name: TREE_2.branch });
    fireEvent.change(within(dialog).getByRole('combobox', { name: '执行次数' }), { target: { value: '1' } });
    expect(panelCtx()).toMatchObject({ attempt: 1, worktreeRef: null });
    fireEvent.change(within(dialog).getByRole('combobox', { name: '合入目标' }), { target: { value: TREE_2.id } });
    expect(panelCtx()).toMatchObject({ attempt: 1, worktreeRef: TREE_2.id });
    await waitFor(() =>
      expect(fake.ipc.sandboxMergePreview).toHaveBeenLastCalledWith(
        { runId: RUN_ID, taskCardId: 'card-1', attempt: 1, targetWorktreeId: TREE_2.id },
        expect.anything(),
      ),
    );
    await waitFor(() => expect(enabled(confirmButton(dialog))).toBe(true));
    fireEvent.click(confirmButton(dialog));

    await screen.findByTestId('merge-receipt', {}, LAZY_WAIT);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(fake.ipc.sandboxMergeOutputs).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attempt: 1, targetWorktreeId: TREE_2.id }));
    const probe = await screen.findByTestId('probe-merge', {}, LAZY_WAIT);
    expect(probe.closest('.tf-merge')).not.toBeNull();
    const receiptCtx = () => ctxAt<MergeReviewPanelContext>(probe);
    expect(receiptCtx().receipt).toBe(result);
    expect(receiptCtx()).toMatchObject({ runId: RUN_ID, cardKey: 'TC-01', taskCardId: 'card-1', attempt: 1, worktreeRef: TREE_2.id });

    // 重开审阅面板：面板内回到默认选择，切换后逐项透传；回执处始终是该次实际合入（第 1 次 · wt-2 · 原回执）
    fireEvent.click(screen.getByRole('button', { name: '审阅并合入到项目…' }));
    const reopened = await screen.findByRole('alertdialog', { name: /合入沙箱产出/ }, LAZY_WAIT);
    const reopenedCtx = () => ctxAt<MergeReviewPanelContext>(within(reopened).getByTestId('probe-merge'));
    await waitFor(() => expect(reopenedCtx()).toMatchObject({ attempt: 2, worktreeRef: null, receipt: null }));
    await within(reopened).findByRole('option', { name: TREE_2.branch });
    fireEvent.change(within(reopened).getByRole('combobox', { name: '合入目标' }), { target: { value: TREE_2.id } });
    expect(reopenedCtx()).toMatchObject({ attempt: 2, worktreeRef: TREE_2.id });
    fireEvent.change(within(reopened).getByRole('combobox', { name: '执行次数' }), { target: { value: '1' } });
    expect(reopenedCtx()).toMatchObject({ attempt: 1, worktreeRef: TREE_2.id });
    fireEvent.change(within(reopened).getByRole('combobox', { name: '合入目标' }), { target: { value: '' } });
    expect(reopenedCtx()).toMatchObject({ attempt: 1, worktreeRef: null });

    expect(screen.getAllByTestId('probe-merge')).toHaveLength(2);
    expect(probe.isConnected).toBe(true);
    expect(probe.closest('[role="alertdialog"]')).toBeNull();
    expect(receiptCtx().receipt).toBe(result);
    expect(receiptCtx()).toMatchObject({ attempt: 1, worktreeRef: TREE_2.id });
  });
});

describe("RQ-7 · SandboxMergeReview 重开面板 → 'merge-review.panel' ctx.receipt = alreadyApplied", () => {
  function renderReview(target: OrchestrationRunView) {
    render(
      <SandboxMergeReview run={target} card={target.taskCards[0]} outputs={target.taskCards[0].outputs} onCancel={vi.fn()} onMerged={vi.fn()} />,
    );
    return screen.getByRole('alertdialog', { name: /合入沙箱产出/ });
  }

  it('预览返回 alreadyApplied 时 ctx.receipt 为该既有合入回执（同一对象）', async () => {
    const applied: MergeReceiptView = {
      mergeId: '0193a5b2-7c41-7d10-9e2f-000000000001',
      mergedFiles: ['docs/guide.md'],
      targetPath: 'D:\\work\\merge-fix',
      commitSha: null,
      forcedOutOfScope: [],
    };
    fake.ipc.sandboxMergePreview.mockResolvedValue(preview({ alreadyApplied: applied }));
    const dialog = renderReview(run());

    await within(dialog).findByTestId('merge-already-applied');
    await waitFor(() => expect(ctxAt<MergeReviewPanelContext>(within(dialog).getByTestId('probe-merge')).receipt).toBe(applied));
    const probe = within(dialog).getByTestId('probe-merge');
    expect(probe.dataset.receipt).toBe(applied.mergeId);
    expect(ctxAt<MergeReviewPanelContext>(probe)).toMatchObject({ runId: RUN_ID, cardKey: 'TC-01', taskCardId: 'card-1', attempt: 1, worktreeRef: null });
  });

  it('预览没有既有合入记录时 ctx.receipt 为 null', async () => {
    fake.ipc.sandboxMergePreview.mockResolvedValue(preview());
    const dialog = renderReview(run());

    await within(dialog).findByTestId('merge-preview-summary');
    expect(ctxAt<MergeReviewPanelContext>(within(dialog).getByTestId('probe-merge')).receipt).toBeNull();
    expect(within(dialog).queryByTestId('merge-already-applied')).toBeNull();
  });

  it('刷新预览在途 / 刷新失败时 ctx.receipt 立即为 null（不沿用旧预览的 alreadyApplied），新预览抵达后换为新回执', async () => {
    const before = appliedReceipt('0193a5b2-7c41-7d10-9e2f-00000000000a');
    const after = appliedReceipt('0193a5b2-7c41-7d10-9e2f-00000000000b');
    const pending = deferred<SandboxMergePreviewRes>();
    fake.ipc.sandboxMergePreview
      .mockResolvedValueOnce(preview({ alreadyApplied: before }))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(preview({ alreadyApplied: after, targetState: '4'.repeat(64) }));
    const dialog = renderReview(run());
    const probe = () => within(dialog).getByTestId('probe-merge');
    const receipt = () => ctxAt<MergeReviewPanelContext>(probe()).receipt;
    const appliedShown = (mergeId: string) =>
      within(dialog).getByTestId('merge-already-applied').querySelector(`code[title="${mergeId}"]`) !== null;

    await waitFor(() => expect(receipt()).toBe(before));
    // 勾选「再次合入」后，确认按钮只受预览新鲜度约束
    fireEvent.click(within(dialog).getByRole('checkbox', { name: MERGE_REVIEW_TEXT.remerge }));
    await waitFor(() => expect(enabled(confirmButton(dialog))).toBe(true));

    // ① 刷新在途（延迟）：点击当下 ctx.receipt 即为 null、确认按钮禁用；面板上方仍只读展示旧预览的既有合入记录
    fireEvent.click(within(dialog).getByRole('button', { name: '刷新预览' }));
    expect(receipt()).toBeNull();
    expect(probe().dataset.receipt).toBe('null');
    expect(enabled(confirmButton(dialog))).toBe(false);
    await waitFor(() => expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(2));
    expect(receipt()).toBeNull();
    expect(enabled(confirmButton(dialog))).toBe(false);
    expect(appliedShown(before.mergeId)).toBe(true);
    expect(ctxAt<MergeReviewPanelContext>(probe())).toMatchObject({ attempt: 1, worktreeRef: null });

    // ② 刷新失败：仍为 null（不回落到旧预览），确认按钮保持禁用
    await act(async () => {
      pending.reject({ code: 'PROCESS_TIMEOUT', message: '读取合入预览超时', retryable: true });
      await pending.promise.catch(() => undefined);
    });
    const retry = await within(dialog).findByRole('button', { name: /重新获取预览/ });
    expect(receipt()).toBeNull();
    expect(probe().dataset.receipt).toBe('null');
    expect(enabled(confirmButton(dialog))).toBe(false);

    // ③ 再次刷新成功：换为新预览返回的新回执（同一对象）
    fireEvent.click(retry);
    expect(receipt()).toBeNull();
    await waitFor(() => expect(receipt()).toBe(after));
    expect(probe().dataset.receipt).toBe(after.mergeId);
    expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(enabled(confirmButton(dialog))).toBe(true));
    expect(appliedShown(after.mergeId)).toBe(true);
  });
});
