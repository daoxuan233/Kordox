/**
 * 新线值决策卡单测（夹具按生成绑定 DecisionView / OrchestrationRunView / SpanView 构造；IPC 经 vi.mock 替换）。
 *
 * 覆盖：沙箱不可用三选项与 T3 显式确认（未确认不发请求；确认凭据只经顶层 confirm，且无 options）；超出预算的超限维度、
 * 「本次不限」解除范围与「提高预算」新上限；执行额度已用尽的冷却作用域化名与恢复条件（不显示设备 ID）；context 解析失败的
 * 只读降级与原始字段名入口（含可解析但形状不符的沙箱 / 容量 context：未知网络策略、不安全的席位化名一律降级，不显示原文）；
 * 已决议 wait_and_resume 且目标仍停泊的卡上挂「等待并续跑」，续跑后结果保留到用户关闭；内置 run 的应用重启决策恢复时仍按
 * 远端重派确认呈现。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../../ipc/errors';
import type { DecisionOption, DecisionView, OrchDecideReq, OrchestrationRunView, SpanView, StepView } from '../../../ipc/types';
import { resetOrchestrationStore, useOrchestrationStore } from '../../../state/orchestration';
import { resetRunInsightsStore } from '../../../state/runInsights';
import { useToastStore } from '../../../state/toast';
import { resetUiStore } from '../../../state/ui';
import { DecisionCard } from '../../chat/DecisionCard';
import { CONTEXT_DEGRADED_NOTE, CONTEXT_FIELDS_LABEL } from '../../chat/DecisionDetails';
import { T3_ACKNOWLEDGE } from '../../common/ConfirmGate';

const fake = vi.hoisted(() => ({
  ipc: {
    orchDecide: vi.fn(),
    orchGet: vi.fn(),
    orchWaitAndResume: vi.fn(),
    runEventsPage: vi.fn(),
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

const T0 = Date.UTC(2026, 11, 16, 9, 0, 0);
const RUN_ID = 'run-dc';
const DIGEST = 'd'.repeat(64);

function option(choice: DecisionOption['choice'], label: string, requiresConfirm = false): DecisionOption {
  return { choice, label, recommended: false, requiresConfirm, disabledReason: null };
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
    createdAt: T0,
    startedAt: null,
    endedAt: null,
    ...overrides,
  };
}

function decision(overrides: Partial<DecisionView> = {}): DecisionView {
  return {
    id: 'dec-1',
    kind: 'sandbox_unavailable',
    state: 'pending',
    taskCardId: null,
    stepId: null,
    anchorSpanId: null,
    title: 'Sandbox unavailable',
    context: '{}',
    options: [],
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
    workflowId: 'custom-flow',
    id: RUN_ID,
    sessionId: 's-1',
    turnId: 't-1',
    projectId: 'p-1',
    smdp: null,
    state: 'awaiting_decision',
    resumeState: 'execution',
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
    createdAt: T0,
    updatedAt: T0,
    endedAt: null,
    errorCode: null,
    errorMessage: null,
    rev: 3,
    ...overrides,
  };
}

function remoteSpan(overrides: Partial<SpanView> = {}): SpanView {
  return {
    id: 'span-remote',
    sessionId: 's-1',
    turnId: 't-1',
    parentSpanId: null,
    role: 'codex',
    provider: 'openai',
    executable: 'codex',
    modelAlias: 'gpt-codex',
    cliModel: 'gpt-codex',
    effort: 'high',
    execNode: 'remote-mac-a',
    runner: 'asnode',
    state: 'interrupted',
    queuedAt: T0,
    startedAt: T0,
    endedAt: T0,
    exitCode: null,
    errorCode: null,
    errorMessage: null,
    finalText: null,
    transcriptLines: 0,
    transcriptSha256: null,
    parserCaps: { file: false, mcp: false, skill: false, usage: false, duration: false },
    remoteJobId: null,
    remoteState: 'unknown',
    rev: 1,
    ...overrides,
  };
}

function seed(current: OrchestrationRunView): void {
  useOrchestrationStore.getState().applyRunEvent(current);
}

function resolved(current: OrchestrationRunView, choice: DecisionView['choice']): OrchestrationRunView {
  return {
    ...current,
    state: 'execution',
    resumeState: null,
    rev: current.rev + 1,
    decisions: current.decisions.map((item) => ({ ...item, state: 'resolved' as const, choice, resolvedAt: T0 + 1000, rev: item.rev + 1 })),
  };
}

function Harness({ anchor = null }: { anchor?: SpanView | null }) {
  const current = useOrchestrationStore((state) => state.runs[RUN_ID]);
  if (!current) return null;
  return <DecisionCard run={current} decision={current.decisions[0]} card={null} anchor={anchor} />;
}

function cardEl(): HTMLElement {
  const el = document.querySelector<HTMLElement>('.decision-card');
  if (!el) throw new Error('决策卡未渲染');
  return el;
}

function optionButton(choice: DecisionOption['choice']): HTMLButtonElement {
  const button = within(cardEl()).getByRole('group', { name: '决策选项' }).querySelector<HTMLButtonElement>(`[data-choice="${choice}"]`);
  if (!button) throw new Error(`缺少选项 ${choice}`);
  return button;
}

function decideCalls(): OrchDecideReq[] {
  return fake.ipc.orchDecide.mock.calls.map(([req]) => req as OrchDecideReq);
}

function challenge(reason: string, tier: string): AppError {
  return new AppError('CONFIRMATION_REQUIRED', 'confirmation required', {
    detail: { confirm: { reason, digest: DIGEST }, tier, summary: 'Confirm this action' },
  });
}

beforeEach(() => {
  resetOrchestrationStore();
  resetRunInsightsStore();
  resetUiStore();
  useToastStore.getState().clear();
  fake.ipc.runEventsPage.mockResolvedValue({ items: [], nextSeq: 0, hasMore: false });
  fake.ipc.orchGet.mockImplementation(() => Promise.resolve(useOrchestrationStore.getState().runs[RUN_ID]));
});

afterEach(() => {
  cleanup();
});

/* ───────────────────────── 沙箱不可用 ───────────────────────── */

describe('沙箱不可用（sandbox_unavailable）', () => {
  const sandboxRun = () =>
    run({
      steps: [step(2, { attempt: 2 })],
      decisions: [
        decision({
          stepId: 'step-2',
          anchorSpanId: 'span-2',
          context: JSON.stringify({ stepId: 'step-2', attempt: 2, minFs: 'Standard', network: 'ProxyOnly' }),
          options: [
            option('wait_and_resume', '等待并续跑'),
            option('run_weak_isolation', '本次以弱隔离运行', true),
            option('stop', '停止编排'),
          ],
        }),
      ],
    });

  it('显示被挂起步骤与所需强度，提供三选项；context 不以原文渲染', async () => {
    seed(sandboxRun());
    render(<Harness />);
    const notes = await screen.findByTestId('sandbox-option-notes');
    expect(notes.textContent).toContain('只授权本步骤本次尝试一次');
    const card = cardEl();
    expect(card.textContent).toContain('步骤 #2 · 执行');
    expect(card.textContent).toContain('第 2 次');
    expect(card.textContent).toContain('文件系统隔离至少 Standard');
    expect(card.textContent).toContain('仅经代理访问网络');
    expect(card.textContent).not.toContain('"minFs"');
    expect(screen.getByTestId('decision-title').textContent).toContain('沙箱不可用');
    const choices = ['wait_and_resume', 'run_weak_isolation', 'stop'] as const;
    expect(choices.map((choice) => optionButton(choice).disabled)).toEqual([false, false, false]);
    expect(optionButton('run_weak_isolation').textContent).toContain('高风险');
  });

  it('T3：未确认时不发请求；确认凭据只经顶层 confirm 提交（无 options），复用同一 requestId', async () => {
    const current = sandboxRun();
    seed(current);
    fake.ipc.orchDecide.mockRejectedValueOnce(challenge('run_weak_isolation', 't3')).mockResolvedValueOnce(resolved(current, 'run_weak_isolation'));
    render(<Harness />);
    await screen.findByTestId('sandbox-option-notes');

    fireEvent.click(optionButton('run_weak_isolation'));
    const gate = screen.getByRole('alertdialog');
    expect(within(gate).getByTestId('confirm-gate-risk').textContent).toContain('只授权步骤 #2 · 执行的第 2 次尝试一次');
    fireEvent.click(within(gate).getByRole('button', { name: '返回' }));
    expect(fake.ipc.orchDecide).not.toHaveBeenCalled();

    fireEvent.click(optionButton('run_weak_isolation'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1));
    expect(decideCalls()[0]).not.toHaveProperty('options');
    expect(decideCalls()[0]).not.toHaveProperty('confirm');

    const t3 = await screen.findByTestId('confirm-gate-tier');
    expect(t3.textContent).toBe('T3');
    const t3Gate = screen.getByRole('alertdialog');
    expect(t3Gate.getAttribute('data-reason')).toBe('run_weak_isolation');
    const confirm = within(t3Gate).getByRole('button', { name: '确认提交' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1);

    fireEvent.click(within(t3Gate).getByLabelText(T3_ACKNOWLEDGE));
    fireEvent.click(within(t3Gate).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(2));
    const [first, second] = decideCalls();
    expect(second.requestId).toBe(first.requestId);
    expect(second.choice).toBe('run_weak_isolation');
    expect(second.confirm).toEqual({ reason: 'run_weak_isolation', digest: DIGEST });
    expect(second).not.toHaveProperty('options');
  });

  it('服务端拒绝重放 / 跨尝试复用时如实显示（不重发）', async () => {
    seed(sandboxRun());
    fake.ipc.orchDecide.mockRejectedValueOnce(new AppError('GUARD_FORBIDDEN', 'DesktopOnly'));
    render(<Harness />);
    await screen.findByTestId('sandbox-option-notes');
    fireEvent.click(optionButton('run_weak_isolation'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认提交' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.some((item) => item.message?.includes('只有桌面端用户可以授权弱隔离运行'))).toBe(true),
    );
    expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['只有 stepId', { stepId: 'step-2' }],
    ['未知网络策略', { stepId: 'step-2', attempt: 2, minFs: 'Standard', network: 'Internet-Direct' }],
    ['未知隔离等级', { stepId: 'step-2', attempt: 2, minFs: 'Extreme', network: 'ProxyOnly' }],
    ['尝试次数非法', { stepId: 'step-2', attempt: 0, minFs: 'Standard', network: 'ProxyOnly' }],
  ])('可解析但形状不符（%s）：只读降级，只列字段名，绝不原样显示未知取值', async (_label, context) => {
    seed(
      run({
        steps: [step(2, { attempt: 2 })],
        decisions: [
          decision({
            stepId: 'step-2',
            anchorSpanId: 'span-2',
            context: JSON.stringify(context),
            options: [option('wait_and_resume', '等待并续跑'), option('run_weak_isolation', '本次以弱隔离运行', true), option('stop', '停止编排')],
          }),
        ],
      }),
    );
    render(<Harness />);
    expect((await screen.findByTestId('decision-context-degraded')).textContent).toBe(CONTEXT_DEGRADED_NOTE);
    expect(optionButton('wait_and_resume').disabled).toBe(true);
    expect(optionButton('run_weak_isolation').disabled).toBe(true);
    expect(optionButton('stop').disabled).toBe(false);
    expect(screen.queryByTestId('sandbox-option-notes')).toBeNull();
    const fields = screen.getByTestId('decision-context-fields');
    for (const key of Object.keys(context)) expect(fields.textContent).toContain(key);
    const text = cardEl().textContent ?? '';
    expect(text).not.toContain('Internet-Direct');
    expect(text).not.toContain('Extreme');
  });
});

/* ───────────────────────── 超出预算 ───────────────────────── */

describe('超出预算（budget_exceeded）', () => {
  const budgetContext = {
    dims: ['tokens', 'cost'],
    used: { tokens: 1200, costNanos: 3_000_000_000, costUnknown: false },
    limits: { maxTokens: 1000, maxCostMicros: 10_000_000, warnRatio: 0.8 },
    exceededDims: ['tokens'],
    pricingVersion: '2026-11',
    consumed: 1200,
    consumedTokens: 1200,
    maxTokens: 1000,
    reason: 'budget',
  };
  const budgetRun = () =>
    run({
      decisions: [
        decision({
          kind: 'budget_exceeded',
          title: 'Budget exceeded',
          context: JSON.stringify(budgetContext),
          options: [
            option('raise_budget', 'Raise budget', true),
            option('unlimited_this_run', 'Unlimited this run', true),
            option('stop', 'Stop'),
          ],
        }),
      ],
    });

  it('显示 exceededDims 与卡面「本次不限」将解除的维（令牌维解除不连带成本维）', async () => {
    seed(budgetRun());
    render(<Harness />);
    const scope = await screen.findByTestId('budget-unlimited-scope');
    expect(scope.textContent).toBe('「本次不限」：将解除本次运行的令牌维上限；成本维仍按上限计量。');
    const card = cardEl();
    expect(card.textContent).toContain('超限维度');
    expect(card.textContent).toContain('令牌维');
    expect(within(card).getByTestId('ri-budget-tokens').className).toContain('is-exceeded');
    expect(within(card).getByTestId('ri-pricing-version').textContent).toContain('2026-11');
    expect(optionButton('unlimited_this_run').textContent).toContain('本次不限');
  });

  it('「本次不限」只提交选项字符串；服务端确认凭据经 options.confirm 补交', async () => {
    const current = budgetRun();
    seed(current);
    fake.ipc.orchDecide.mockRejectedValueOnce(challenge('budget_override', 't2')).mockResolvedValueOnce(resolved(current, 'unlimited_this_run'));
    render(<Harness />);
    await screen.findByTestId('budget-unlimited-scope');
    fireEvent.click(optionButton('unlimited_this_run'));
    expect(within(screen.getByRole('alertdialog')).getByTestId('confirm-gate-risk').textContent).toContain('成本维仍按上限计量');
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1));
    expect(decideCalls()[0]).not.toHaveProperty('options');
    await screen.findByTestId('confirm-gate-facts');
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(2));
    expect(decideCalls()[1].options).toEqual({ confirm: { reason: 'budget_override', digest: DIGEST } });
  });

  it('「提高预算」须填写大于当前上限的新上限，请求只带后端既有的 newMaxTokens', async () => {
    const current = budgetRun();
    seed(current);
    fake.ipc.orchDecide.mockResolvedValueOnce(resolved(current, 'raise_budget'));
    render(<Harness />);
    const input = await screen.findByTestId('budget-raise-input');
    expect(optionButton('raise_budget').disabled).toBe(true);
    fireEvent.change(input, { target: { value: '900' } });
    expect(cardEl().textContent).toContain('新的令牌上限须大于当前上限 1,000');
    expect(optionButton('raise_budget').disabled).toBe(true);
    fireEvent.change(input, { target: { value: '5000' } });
    expect(optionButton('raise_budget').disabled).toBe(false);
    fireEvent.click(optionButton('raise_budget'));
    expect(within(screen.getByRole('alertdialog')).getByTestId('confirm-gate-risk').textContent).toContain('提高到 5,000');
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1));
    expect(decideCalls()[0].choice).toBe('raise_budget');
    expect(decideCalls()[0].options).toEqual({ newMaxTokens: 5000 });
  });
});

/* ───────────────────────── 执行额度已用尽 ───────────────────────── */

describe('执行额度已用尽（capacity_exhausted）', () => {
  it('显示冷却作用域化名、预计恢复条件与等待并续跑说明；不显示设备 ID', async () => {
    seed(
      run({
        decisions: [
          decision({
            kind: 'capacity_exhausted',
            title: 'Execution capacity exhausted',
            context: JSON.stringify({
              run_id: RUN_ID,
              node_id: 'exec',
              step_id: 'step-1',
              span_id: 'span-1',
              seat: { executableId: 'codex', aliasId: 'gpt-codex', effort: 'high', deviceId: 'dev-secret-7' },
              exec_node: 'dev-secret-7',
              until_ms: null,
              unknown_reset: true,
            }),
            options: [option('wait_and_resume', '等待并续跑'), option('switch_seat', '确认使用此席位一次'), option('stop', '停止编排')],
          }),
        ],
      }),
    );
    render(<Harness />);
    expect(await screen.findByTestId('capacity-wait-note')).toBeTruthy();
    const card = cardEl();
    expect(card.textContent).toContain('codex · gpt-codex');
    expect(card.textContent).toContain('远端节点（未命名）');
    expect(card.textContent).toContain('恢复时间未知：需要显式探测确认');
    expect(card.textContent).not.toContain('dev-secret-7');
    expect(within(card).getByTestId('ri-open').textContent).toContain('查看运行时间线');
  });

  const capacityContext = JSON.stringify({
    run_id: RUN_ID,
    node_id: 'exec',
    step_id: 'step-1',
    span_id: 'span-1',
    seat: { executableId: 'codex', aliasId: 'gpt-codex', effort: 'high', deviceId: 'dev-secret-7' },
    exec_node: 'local',
    until_ms: null,
    unknown_reset: true,
  });
  /** 停泊夹具：步骤 #1 仍停在决策锚定的 span-1 上（pending，未重新派发）。 */
  const parkedRun = () =>
    run({
      state: 'execution',
      resumeState: null,
      steps: [step(1, { state: 'pending', spanId: 'span-1' })],
      decisions: [
        decision({
          kind: 'capacity_exhausted',
          state: 'resolved',
          choice: 'wait_and_resume',
          stepId: 'step-1',
          anchorSpanId: 'span-1',
          context: capacityContext,
          resolvedAt: T0 + 10,
        }),
      ],
    });

  it('已决议为 wait_and_resume 且目标仍停泊的卡上挂「等待并续跑」，点击才发起显式请求；续跑后结果仍保留在卡上', async () => {
    const parked = parkedRun();
    seed(parked);
    // 续跑成功：步骤换了新 span 并进入 running（目标不再停泊）
    fake.ipc.orchWaitAndResume.mockResolvedValueOnce({
      ...parked,
      rev: parked.rev + 1,
      steps: [step(1, { state: 'running', spanId: 'span-1b', startedAt: T0 + 20 })],
    });
    render(<Harness />);
    const trigger = await screen.findByTestId('ri-wait-resume-trigger');
    expect(fake.ipc.orchWaitAndResume).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    expect((await screen.findByTestId('ri-wait-resume-result')).dataset.outcome).toBe('resumed');
    expect(fake.ipc.orchWaitAndResume).toHaveBeenCalledWith({ runId: RUN_ID, requestId: expect.any(String) });
    // 快照已写回（目标不再停泊）：卡上不再提供触发，但结果保留到用户关闭
    expect(useOrchestrationStore.getState().runs[RUN_ID].rev).toBe(parked.rev + 1);
    expect(screen.queryByTestId('ri-wait-resume-trigger')).toBeNull();
    fireEvent.click(screen.getByTestId('ri-wait-resume-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('ri-wait-resume')).toBeNull());
  });

  it('只有决策历史、目标步骤已在执行（或不存在）时不挂「等待并续跑」', async () => {
    const running = { ...parkedRun(), steps: [step(1, { state: 'running', spanId: 'span-1b' })] };
    seed(running);
    render(<Harness />);
    await screen.findByTestId('capacity-wait-note');
    expect(screen.queryByTestId('ri-wait-resume')).toBeNull();
  });

  it('续跑后同一谱系的新尝试（新 stepId / 新 span / 更大的 attempt）已开始运行：旧失败尝试行不再挂「等待并续跑」', async () => {
    const base = parkedRun();
    seed({
      ...base,
      steps: [
        step(1, { state: 'failed', spanId: 'span-1', attempt: 1, startedAt: T0, endedAt: T0 + 5 }),
        step(2, { state: 'running', spanId: 'span-2', attempt: 2, startedAt: T0 + 30 }),
      ],
    });
    render(<Harness />);
    await screen.findByTestId('capacity-wait-note');
    expect(screen.queryByTestId('ri-wait-resume')).toBeNull();
  });

  it('续跑被拒绝且重开的正是本卡（同一决策重新待决）：卡片转为可决策，保留的「被拒绝」结果仍显示，直到用户关闭', async () => {
    const parked = parkedRun();
    seed(parked);
    fake.ipc.orchWaitAndResume.mockResolvedValueOnce({
      ...parked,
      state: 'awaiting_decision',
      resumeState: 'execution',
      rev: parked.rev + 1,
      decisions: parked.decisions.map((item) => ({
        ...item,
        state: 'pending' as const,
        choice: null,
        resolvedAt: null,
        rev: item.rev + 1,
        options: [option('wait_and_resume', '等待并续跑'), option('switch_seat', '确认使用此席位一次'), option('stop', '停止编排')],
      })),
    });
    render(<Harness />);
    fireEvent.click(await screen.findByTestId('ri-wait-resume-trigger'));
    await waitFor(() => expect(cardEl().dataset.decisionState).toBe('pending'));
    // 本卡已重开为待决：选项可用，同时保留的结果不随卡片状态隐藏
    expect(within(cardEl()).getByRole('group', { name: '决策选项' })).toBeTruthy();
    const result = await screen.findByTestId('ri-wait-resume-result');
    expect(result.dataset.outcome).toBe('reopened');
    expect(screen.getByTestId('ri-wait-resume').dataset.eligible).toBe('false');
    expect(screen.queryByTestId('ri-wait-resume-trigger')).toBeNull();
    fireEvent.click(screen.getByTestId('ri-wait-resume-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('ri-wait-resume')).toBeNull());
  });

  it('席位化名形状不安全（账号 / 路径）时只读降级：只列字段名，不显示原文', async () => {
    seed(
      run({
        decisions: [
          decision({
            kind: 'capacity_exhausted',
            title: 'Execution capacity exhausted',
            context: JSON.stringify({
              seat: { executableId: 'C:\\tools\\codex.exe', aliasId: 'someone@example.com', deviceId: 'dev-secret-7' },
              exec_node: 'dev-secret-7',
              until_ms: null,
              unknown_reset: true,
            }),
            options: [option('wait_and_resume', '等待并续跑'), option('switch_seat', '确认使用此席位一次'), option('stop', '停止编排')],
          }),
        ],
      }),
    );
    render(<Harness />);
    expect((await screen.findByTestId('decision-context-degraded')).textContent).toBe(CONTEXT_DEGRADED_NOTE);
    expect(optionButton('wait_and_resume').disabled).toBe(true);
    expect(optionButton('switch_seat').disabled).toBe(true);
    expect(optionButton('stop').disabled).toBe(false);
    expect(screen.getByTestId('decision-context-fields').textContent).toContain('seat');
    const text = cardEl().textContent ?? '';
    expect(text).not.toContain('someone@example.com');
    expect(text).not.toContain('codex.exe');
    expect(text).not.toContain('dev-secret-7');
    expect(screen.queryByTestId('capacity-wait-note')).toBeNull();
  });
});

/* ───────────────────────── context 解析失败 ───────────────────────── */

describe('context 解析失败：只读降级', () => {
  it('只保留停止；「在详情中查看原始字段名」只列字段名、不显示值', async () => {
    seed(
      run({
        decisions: [
          decision({
            context: JSON.stringify({ accountEmail: 'someone@example.com', quotaScope: 'label:secret-scope', note: 'raw evidence body' }),
            options: [option('wait_and_resume', '等待并续跑'), option('run_weak_isolation', '本次以弱隔离运行', true), option('stop', '停止编排')],
          }),
        ],
      }),
    );
    render(<Harness />);
    expect((await screen.findByTestId('decision-context-degraded')).textContent).toBe(CONTEXT_DEGRADED_NOTE);
    expect(optionButton('wait_and_resume').disabled).toBe(true);
    expect(optionButton('run_weak_isolation').disabled).toBe(true);
    expect(optionButton('stop').disabled).toBe(false);
    const fields = screen.getByTestId('decision-context-fields');
    expect(within(fields).getByText(CONTEXT_FIELDS_LABEL)).toBeTruthy();
    expect(fields.textContent).toContain('accountEmail');
    expect(fields.textContent).toContain('quotaScope');
    const text = cardEl().textContent ?? '';
    expect(text).not.toContain('someone@example.com');
    expect(text).not.toContain('secret-scope');
    expect(text).not.toContain('raw evidence body');
  });

  it('不是 JSON 时同样降级，且没有可列出的字段名', async () => {
    seed(run({ decisions: [decision({ kind: 'capacity_exhausted', context: 'Execution capacity exhausted: <raw>', options: [option('stop', '停止编排')] })] }));
    render(<Harness />);
    await screen.findByTestId('decision-context-degraded');
    expect(screen.getByTestId('decision-context-fields').textContent).toContain('没有可列出的字段名');
    expect(cardEl().textContent).not.toContain('<raw>');
  });
});

/* ───────────────────────── F-11 远端重派确认 ───────────────────────── */

describe('内置 run 的应用重启决策恢复（远端重派确认呈现不变）', () => {
  it('远端步骤恢复须先核对旧任务；服务端 remote_redispatch 挑战以同一 requestId 经 options.confirm 补交', async () => {
    const builtin = run({
      workflowId: undefined,
      decisions: [
        decision({
          kind: 'app_restarted',
          title: '应用重启：远端步骤待恢复',
          context: '应用重启时该远端步骤仍在运行。',
          anchorSpanId: 'span-remote',
          options: [option('resume', '恢复中断的步骤（新建 span）', true), option('stop', '停止编排')],
        }),
      ],
    });
    seed(builtin);
    fake.ipc.orchDecide.mockRejectedValueOnce(challenge('remote_redispatch', 't2')).mockResolvedValueOnce(resolved(builtin, 'resume'));
    render(<Harness anchor={remoteSpan()} />);
    expect(optionButton('resume').disabled).toBe(true);
    fireEvent.click(within(cardEl()).getByLabelText(/我已核对远端旧任务/));
    expect(optionButton('resume').disabled).toBe(false);
    fireEvent.click(optionButton('resume'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1));
    const gate = await screen.findByTestId('confirm-gate-facts');
    expect(screen.getByRole('alertdialog').getAttribute('data-reason')).toBe('remote_redispatch');
    expect(within(gate).getByTestId('confirm-gate-reason').textContent).toContain('远端重派');
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(2));
    const [first, second] = decideCalls();
    expect(second.requestId).toBe(first.requestId);
    expect(second.options).toEqual({ confirm: { reason: 'remote_redispatch', digest: DIGEST } });
  });
});
