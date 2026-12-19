/**
 * 评审门禁配置与耗尽策略（M0-F03 · unified-plan §2.4.4）单测。
 *
 * 覆盖：
 * - 新建门禁默认「耗尽后暂停等待人工（推荐）」+ 最多退回 2 轮；耗尽策略只能选暂停 / 带风险放行（已废弃的 continue 不可选）；
 * - 「耗尽后带风险放行」风险确认（ConfirmGate，role="alertdialog"）：必须勾选「我已知晓风险」才写入
 *   `riskAck.acknowledgedByUser = true`；「连带忽略阻塞级问题」（includeBlocking）是独立勾选项；
 *   点击「取消」或按 Esc（输入法组字期间不响应）回退为 `halt_for_user` 且不留下 riskAck；
 * - `maxRounds = 0`：编辑器新建区与门禁列表显示「不限」并附成本与人工监督提醒，画布（CustomDagView）徽标同步；
 * - 旧模板 `continue`：画布蓝图提示迁移并按暂停显示；进入编辑器时横幅提示并自动转为 `halt_for_user`，保存后不再写回废弃值；
 * - 源码约束：门禁相关文件零颜色字面量、不含内部编号或禁止词。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（内存模拟，不引用开发态 mock 目录，G0）。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_ID,
  type ReviewGateSpec,
  type StepView,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowTemplateSpec,
} from '../../../ipc/types';
import { resetAliasesStore } from '../../../state/aliases';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { resetCustomDriversStore } from '../../../state/customDrivers';
import { resetOrchestrationStore } from '../../../state/orchestration';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { resetReviewStore } from '../../../state/review';
import { resetUiStore } from '../../../state/ui';
import { resetWorkflowsStore, useWorkflowsStore } from '../../../state/workflows';
import { resetOrchComposerStore } from '../../composer/orchComposerStore';
import { resetCanvasStore } from '../canvasStore';
import { CustomDagView } from '../CustomDagView';
import { TopologyCanvas } from '../TopologyCanvas';
import { RISK_CONFIRM_COPY, WorkflowEditor, clampRounds, editorProblem } from '../WorkflowEditor';
import {
  GATE_DEFAULT_EXHAUSTION,
  GATE_DEFAULT_ROUNDS,
  GATE_EXHAUSTION_CHOICES,
  GATE_LEGACY_NOTE,
  GATE_UNLIMITED_NOTE,
  effectiveExhaustion,
  gateBadgeText,
  gateHint,
  gateRoundsText,
  gatesForSave,
  legacyExhaustionGates,
  migrateLegacyGates,
  newReviewGate,
  riskAckText,
  withExhaustion,
} from '../workflowModel';

const fake = vi.hoisted(() => ({
  ipc: {
    workflowList: vi.fn(),
    workflowSave: vi.fn(),
    workflowClone: vi.fn(),
    workflowDelete: vi.fn(),
    driverList: vi.fn(),
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
    settingsUpdate: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

/* ───────────────────────── 夹具 ───────────────────────── */

const T = Date.UTC(2026, 11, 3, 4, 0, 0);
const SESSION_ID = 's-gate';
const LAZY = { timeout: 5000 } as const;

const ROUTE = '「交叉审阅」退回「方案设计」';
const GATE_ROUNDS_NAME = `${ROUTE}的最大轮数`;
const GATE_POLICY_NAME = `${ROUTE}的耗尽策略`;
const SAVED_TEXT = '已保存编排，下次「编排协作」将按此流程运行';
const RISK_DIALOG = /^耗尽后带风险放行/;

function node(id: string, label: string, kind: WorkflowNode['kind'], y: number, patch: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id,
    label,
    kind,
    slot: null,
    writePermission: kind === 'execute' ? 'sandbox_write' : 'read_only',
    promptTemplate: `${label}的职责`,
    binding: null,
    x: patch.x ?? 0,
    y,
    ...patch,
  };
}

function edge(from: string, to: string, condition: WorkflowEdge['condition'] = null): WorkflowEdge {
  return { id: `${from}-${to}${condition === 'on_reject' ? '-reject' : ''}`, from, to, condition, label: null };
}

/** 交叉审阅「check」不通过时退回方案设计「design」的门禁。 */
function gate(patch: Partial<ReviewGateSpec> = {}): ReviewGateSpec {
  return {
    id: 'check-design',
    label: '交叉审阅',
    reviewNodeId: 'check',
    targetNodeId: 'design',
    maxRounds: 2,
    onExhausted: 'halt_for_user',
    ...patch,
  };
}

/** 方案设计 → 交叉审阅 → 最终汇报；带门禁时补上「退回重做」回路连线。 */
function pipeline(gates: ReviewGateSpec[] = [], id = 'wf-gate', name = '门禁流水线'): WorkflowTemplateSpec {
  const edges = [edge('design', 'check'), edge('check', 'report', 'on_approve')];
  if (gates.length > 0) edges.push(edge('check', 'design', 'on_reject'));
  return {
    id,
    name,
    description: '',
    builtin: false,
    dispatcher: { enabled: true, summaryModel: null, effort: null },
    nodes: [node('design', '方案设计', 'proposal', 0), node('check', '交叉审阅', 'review', 150), node('report', '最终汇报', 'summarize', 300)],
    edges,
    gates,
    isolation: { execution: 'sandbox', writeIsolation: 'write_lock' },
    updatedAt: 0,
  };
}

const OFFICIAL: WorkflowTemplateSpec = {
  ...pipeline([], BUILTIN_WORKFLOW_ID, 'Layout Design'),
  builtin: true,
  nodes: [node('dispatcher', 'Dispatcher', 'triage', 0), node('summarize', 'Summarize', 'summarize', 150)],
  edges: [edge('dispatcher', 'summarize')],
};

function step(seq: number, workflowNodeId: string, state: StepView['state']): StepView {
  return {
    workflowNodeId,
    id: `step-${seq}`,
    seq,
    phase: 'planning',
    kind: 'proposal',
    role: 'claude',
    round: 1,
    attempt: 1,
    taskCardId: null,
    subjectStepId: null,
    spanId: `sp-${seq}`,
    state,
    outputSummary: null,
    outputError: null,
    createdAt: T + seq * 1000,
    startedAt: state === 'pending' ? null : T + seq * 1000 + 100,
    endedAt: state === 'done' ? T + seq * 1000 + 900 : null,
  };
}

/** design 被执行 3 次（首轮 + 2 次退回重做）：门禁当前第 2 轮。 */
const ROUND_TWO_STEPS: readonly StepView[] = [
  step(1, 'design', 'done'),
  step(2, 'check', 'done'),
  step(3, 'design', 'done'),
  step(4, 'check', 'done'),
  step(5, 'design', 'running'),
];

function installBackend(): void {
  fake.ipc.workflowList.mockImplementation(async () => [...useWorkflowsStore.getState().workflows]);
  fake.ipc.workflowSave.mockImplementation(async ({ template: next }: { template: WorkflowTemplateSpec }) => ({ ...next, updatedAt: T }));
  fake.ipc.driverList.mockImplementation(async () => []);
}

function seedWorkflows(list: WorkflowTemplateSpec[], activeWorkflowId: string): void {
  useWorkflowsStore.setState({ status: 'ready', workflows: list, activeWorkflowId, error: null });
}

function renderEditor(template: WorkflowTemplateSpec): HTMLElement {
  render(<WorkflowEditor template={template} onClose={vi.fn()} />);
  return screen.getByRole('region', { name: '编辑流程' });
}

function select(scope: HTMLElement, name: string, value: string): void {
  fireEvent.change(within(scope).getByRole('combobox', { name }), { target: { value } });
}

function policyOf(scope: HTMLElement, name = '耗尽策略'): HTMLSelectElement {
  return within(scope).getByRole('combobox', { name }) as HTMLSelectElement;
}

function gateItem(editor: HTMLElement, id = 'check-design'): HTMLElement {
  const el = editor.querySelector<HTMLElement>(`[data-gate-item="${id}"]`);
  if (!el) throw new Error(`门禁 ${id} 未渲染`);
  return el;
}

function messageText(editor: HTMLElement): string | null {
  return editor.querySelector('.wfe-msg')?.textContent ?? null;
}

function prepareNewGate(editor: HTMLElement): void {
  select(editor, '审阅节点', 'check');
  select(editor, '退回目标', 'design');
}

function lastSaved(): WorkflowTemplateSpec {
  const calls = fake.ipc.workflowSave.mock.calls;
  return (calls[calls.length - 1][0] as { template: WorkflowTemplateSpec }).template;
}

async function saveAndSettle(editor: HTMLElement, times: number): Promise<WorkflowTemplateSpec> {
  fireEvent.click(within(editor).getByRole('button', { name: '保存编排' }));
  await waitFor(() => expect(fake.ipc.workflowSave).toHaveBeenCalledTimes(times));
  await waitFor(() => expect(editor.getAttribute('data-dirty')).toBe('false'));
  return lastSaved();
}

function riskDialog(scope: HTMLElement) {
  const dialog = within(scope).getByRole('alertdialog', { name: RISK_DIALOG });
  return {
    dialog,
    ack: within(dialog).getByRole('checkbox', { name: RISK_CONFIRM_COPY.acknowledge }) as HTMLInputElement,
    blocking: within(dialog).getByRole('checkbox', { name: RISK_CONFIRM_COPY.includeBlocking }) as HTMLInputElement,
    confirm: within(dialog).getByRole('button', { name: RISK_CONFIRM_COPY.confirm }) as HTMLButtonElement,
    cancel: within(dialog).getByRole('button', { name: RISK_CONFIRM_COPY.cancel }) as HTMLButtonElement,
  };
}

function gateBadge(id = 'check-design'): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-gate-id="${id}"]`);
  if (!el) throw new Error(`门禁徽标 ${id} 未渲染`);
  return el;
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
  resetUiStore({ search: '', storage: null });
  resetCliStatusStore();
  resetAliasesStore();
  resetOrchestrationStore();
  resetReviewStore();
  resetOrchComposerStore();
  resetCanvasStore();
  resetWorkspaceStore();
  resetWorkflowsStore();
  resetCustomDriversStore();
  installBackend();
  useWorkspaceStore.setState({ activeSessionId: SESSION_ID });
  useCliStatusStore.setState({ status: 'ready', cli: [], nodes: [], cliError: null, nodesError: null });
});

afterEach(() => {
  cleanup();
  resetWorkflowsStore();
  resetCustomDriversStore();
  resetOrchestrationStore();
  resetCanvasStore();
});

/* ───────────────────────── 默认值 ───────────────────────── */

describe('新建评审门禁默认值', () => {
  it('模型：默认最多退回 2 轮、耗尽后暂停等待人工；未完成风险确认的「带风险放行」一律回落为暂停且不带 riskAck', () => {
    expect(GATE_DEFAULT_ROUNDS).toBe(2);
    expect(GATE_DEFAULT_EXHAUSTION).toBe('halt_for_user');
    expect(GATE_EXHAUSTION_CHOICES).toEqual(['halt_for_user', 'accept_with_risk']);
    const init = { id: 'g-1', label: '交叉审阅', reviewNodeId: 'check', targetNodeId: 'design' };

    const fresh = newReviewGate(init);
    expect(fresh).toEqual({ ...init, maxRounds: 2, onExhausted: 'halt_for_user' });
    expect('riskAck' in fresh).toBe(false);

    for (const ack of [null, { acknowledgedByUser: false, includeBlocking: true }]) {
      const unconfirmed = newReviewGate(init, 'accept_with_risk', ack);
      expect(unconfirmed.onExhausted).toBe('halt_for_user');
      expect('riskAck' in unconfirmed).toBe(false);
    }
    expect(newReviewGate({ ...init, maxRounds: 0 }).maxRounds).toBe(0);

    // 轮数：0 = 不限、上限 5；负数夹到 0；非数值回到默认 2 轮
    expect([clampRounds(0), clampRounds(-3), clampRounds(9), clampRounds(2.6), clampRounds(Number.NaN)]).toEqual([0, 0, 5, 3, 2]);
  });

  it('编辑器：新建区缺省 2 轮 + 耗尽后暂停等待人工（推荐），不提供已废弃的 continue；添加并保存后写入默认值且不带 riskAck', async () => {
    const editor = renderEditor(pipeline());
    const rounds = within(editor).getByRole('spinbutton', { name: '最大退回轮数' }) as HTMLInputElement;
    expect(rounds.value).toBe('2');
    expect(rounds.getAttribute('aria-valuetext')).toBe('2 轮');
    expect([rounds.min, rounds.max]).toEqual(['0', '5']);
    const policy = policyOf(editor);
    expect(policy.value).toBe('halt_for_user');
    expect(Array.from(policy.options).map((item) => [item.value, item.textContent])).toEqual([
      ['halt_for_user', '耗尽后暂停等待人工（推荐）'],
      ['accept_with_risk', '耗尽后带风险放行'],
    ]);
    expect(within(editor).queryByTestId('new-gate-unlimited')).toBeNull();
    expect(within(editor).queryByTestId('new-gate-cost-note')).toBeNull();
    expect(within(editor).queryByTestId('new-gate-risk-ack')).toBeNull();

    prepareNewGate(editor);
    fireEvent.click(within(editor).getByRole('button', { name: '添加门禁' }));
    expect(messageText(editor)).toBe('已添加审阅门禁：最多退回 2 轮 · 耗尽后暂停等待人工（推荐）');
    const item = gateItem(editor);
    expect(item.getAttribute('data-exhaustion')).toBe('halt_for_user');
    expect((within(item).getByRole('spinbutton', { name: GATE_ROUNDS_NAME }) as HTMLInputElement).value).toBe('2');
    const gatePolicy = policyOf(item, GATE_POLICY_NAME);
    expect(gatePolicy.value).toBe('halt_for_user');
    expect(Array.from(gatePolicy.options).map((opt) => opt.value)).not.toContain('continue');
    expect(within(item).queryByTestId('gate-risk-ack')).toBeNull();

    const saved = await saveAndSettle(editor, 1);
    expect(saved.gates).toEqual([
      { id: 'check-design', label: '交叉审阅', reviewNodeId: 'check', targetNodeId: 'design', maxRounds: 2, onExhausted: 'halt_for_user' },
    ]);
    expect('riskAck' in saved.gates[0]).toBe(false);
    expect(saved.edges).toContainEqual(expect.objectContaining({ from: 'check', to: 'design', condition: 'on_reject' }));
    expect(messageText(editor)).toBe(SAVED_TEXT);
  });
});

/* ───────────────────────── 带风险放行 · 风险确认 ───────────────────────── */

describe('「耗尽后带风险放行」风险确认', () => {
  it('模型：riskAck 只随已确认的「带风险放行」写入；改回暂停清除 riskAck；运行时策略与后端一致', () => {
    const acked = withExhaustion(gate(), 'accept_with_risk', { acknowledgedByUser: true, includeBlocking: false });
    expect(acked).toMatchObject({ onExhausted: 'accept_with_risk', riskAck: { acknowledgedByUser: true, includeBlocking: false } });
    expect(effectiveExhaustion(acked)).toBe('accept_with_risk');
    expect(riskAckText(acked.riskAck)).toBe('已确认风险 · 阻塞级问题仍暂停');
    expect(riskAckText({ acknowledgedByUser: true, includeBlocking: true })).toBe('已确认风险 · 连带忽略阻塞级问题');
    expect(riskAckText(null)).toBe('尚未确认风险（运行时按暂停处理）');
    expect(gateHint(acked)).toContain('带风险通过');

    const back = withExhaustion(acked, 'halt_for_user');
    expect(back.onExhausted).toBe('halt_for_user');
    expect('riskAck' in back).toBe(false);

    // 选了带风险放行但未确认：运行时按暂停处理，保存前校验拦截
    const unacked = gate({ onExhausted: 'accept_with_risk', riskAck: { acknowledgedByUser: false, includeBlocking: true } });
    expect(effectiveExhaustion(unacked)).toBe('halt_for_user');
    expect(gateHint(unacked)).toContain('尚未完成风险确认');
    expect(editorProblem(pipeline([unacked]))).toBe('审阅门禁 「交叉审阅」→「方案设计」 选择了「耗尽后带风险放行」，但尚未完成风险确认');
    expect(editorProblem(pipeline([acked]))).toBeNull();
  });

  it('新建区：弹出风险确认；必须勾选「我已知晓风险」才能确认，「连带忽略阻塞级问题」是独立勾选项，确认后写入 riskAck', async () => {
    const editor = renderEditor(pipeline());
    prepareNewGate(editor);
    select(editor, '耗尽策略', 'accept_with_risk');

    const { dialog, ack, blocking, confirm, cancel } = riskDialog(editor);
    expect(dialog.textContent).toContain('新建门禁：「交叉审阅」→「方案设计」');
    expect(dialog.textContent).toContain(RISK_CONFIRM_COPY.impact);
    expect(within(dialog).getByTestId('confirm-gate-risk').textContent).toContain('阻塞级问题默认仍会暂停');
    // 安全默认：焦点落在「取消」；确认期间新建区停在「带风险放行」且不能添加门禁
    expect(document.activeElement).toBe(cancel);
    expect(policyOf(editor).value).toBe('accept_with_risk');
    expect((within(editor).getByRole('button', { name: '添加门禁' }) as HTMLButtonElement).disabled).toBe(true);

    expect([ack.checked, blocking.checked, confirm.disabled]).toEqual([false, false, true]);
    expect(document.getElementById(blocking.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
      RISK_CONFIRM_COPY.includeBlockingHint,
    );
    // 只勾「连带忽略阻塞级问题」不能代替「我已知晓风险」
    fireEvent.click(blocking);
    expect([ack.checked, blocking.checked, confirm.disabled]).toEqual([false, true, true]);
    fireEvent.click(confirm);
    expect(within(editor).getByRole('alertdialog')).toBe(dialog);
    expect(within(editor).queryByTestId('new-gate-risk-ack')).toBeNull();
    // 勾选「我已知晓风险」后可确认；两个勾选项互不联动
    fireEvent.click(ack);
    expect([ack.checked, blocking.checked, confirm.disabled]).toEqual([true, true, false]);
    fireEvent.click(blocking);
    fireEvent.click(blocking);
    expect([ack.checked, blocking.checked]).toEqual([true, true]);
    fireEvent.click(confirm);

    expect(within(editor).queryByRole('alertdialog')).toBeNull();
    expect(within(editor).getByTestId('new-gate-risk-ack').textContent).toBe('已确认风险 · 连带忽略阻塞级问题');
    expect(messageText(editor)).toBe('已确认风险：轮次用尽后带风险放行（已确认风险 · 连带忽略阻塞级问题）');
    expect(policyOf(editor).value).toBe('accept_with_risk');

    fireEvent.click(within(editor).getByRole('button', { name: '添加门禁' }));
    expect(messageText(editor)).toBe('已添加审阅门禁：最多退回 2 轮 · 耗尽后带风险放行');
    // 风险放行只对本次添加的门禁生效：新建区回到安全默认
    expect(policyOf(editor).value).toBe('halt_for_user');
    expect(within(editor).queryByTestId('new-gate-risk-ack')).toBeNull();
    const item = gateItem(editor);
    expect(item.getAttribute('data-exhaustion')).toBe('accept_with_risk');
    expect(item.classList.contains('is-risk')).toBe(true);
    expect(policyOf(item, GATE_POLICY_NAME).value).toBe('accept_with_risk');
    expect(within(item).getByTestId('gate-risk-ack').textContent).toBe('已确认风险 · 连带忽略阻塞级问题');
    expect(within(item).queryByRole('button', { name: '完成风险确认' })).toBeNull();

    const saved = await saveAndSettle(editor, 1);
    expect(saved.gates).toEqual([
      expect.objectContaining({
        reviewNodeId: 'check',
        targetNodeId: 'design',
        maxRounds: 2,
        onExhausted: 'accept_with_risk',
        riskAck: { acknowledgedByUser: true, includeBlocking: true },
      }),
    ]);
  });

  it('门禁列表：只勾选「我已知晓风险」→ includeBlocking = false；改回暂停后 riskAck 被清除', async () => {
    const editor = renderEditor(pipeline([gate()]));
    const item = gateItem(editor);
    expect(editor.getAttribute('data-dirty')).toBe('false');
    select(item, GATE_POLICY_NAME, 'accept_with_risk');

    const { dialog, ack, blocking, confirm } = riskDialog(item);
    expect(dialog.textContent).toContain('「交叉审阅」→「方案设计」');
    expect(policyOf(item, GATE_POLICY_NAME).value).toBe('accept_with_risk');
    expect(item.getAttribute('data-exhaustion')).toBe('halt_for_user');
    fireEvent.click(ack);
    expect(blocking.checked).toBe(false);
    fireEvent.click(confirm);

    expect(within(item).queryByRole('alertdialog')).toBeNull();
    expect(item.getAttribute('data-exhaustion')).toBe('accept_with_risk');
    expect(within(item).getByTestId('gate-risk-ack').textContent).toBe('已确认风险 · 阻塞级问题仍暂停');
    expect(editor.getAttribute('data-dirty')).toBe('true');
    let saved = await saveAndSettle(editor, 1);
    expect(saved.gates[0]).toMatchObject({ onExhausted: 'accept_with_risk', riskAck: { acknowledgedByUser: true, includeBlocking: false } });

    select(item, GATE_POLICY_NAME, 'halt_for_user');
    expect(item.getAttribute('data-exhaustion')).toBe('halt_for_user');
    expect(within(item).queryByTestId('gate-risk-ack')).toBeNull();
    saved = await saveAndSettle(editor, 2);
    expect(saved.gates[0].onExhausted).toBe('halt_for_user');
    expect('riskAck' in saved.gates[0]).toBe(false);
  });

  it('取消：回退为 halt_for_user 且不写入 riskAck；重新打开时两个勾选项都已重置', async () => {
    const editor = renderEditor(pipeline());
    prepareNewGate(editor);
    select(editor, '耗尽策略', 'accept_with_risk');
    let risk = riskDialog(editor);
    fireEvent.click(risk.blocking);
    fireEvent.click(risk.ack);
    fireEvent.click(risk.cancel);

    expect(within(editor).queryByRole('alertdialog')).toBeNull();
    expect(policyOf(editor).value).toBe('halt_for_user');
    expect(within(editor).queryByTestId('new-gate-risk-ack')).toBeNull();
    expect(messageText(editor)).toBe('已取消带风险放行：轮次用尽后仍暂停等待人工');

    // 再次打开：上一次的勾选不会残留
    select(editor, '耗尽策略', 'accept_with_risk');
    risk = riskDialog(editor);
    expect([risk.ack.checked, risk.blocking.checked, risk.confirm.disabled]).toEqual([false, false, true]);
    fireEvent.click(risk.cancel);

    fireEvent.click(within(editor).getByRole('button', { name: '添加门禁' }));
    expect(messageText(editor)).toBe('已添加审阅门禁：最多退回 2 轮 · 耗尽后暂停等待人工（推荐）');
    const saved = await saveAndSettle(editor, 1);
    expect(saved.gates[0].onExhausted).toBe('halt_for_user');
    expect('riskAck' in saved.gates[0]).toBe(false);
  });

  it('Esc：输入法组字期间不响应；非 IME 的 Esc 回退为 halt_for_user，已勾选的确认不会写入', () => {
    const editor = renderEditor(pipeline([gate()]));
    const item = gateItem(editor);
    select(item, GATE_POLICY_NAME, 'accept_with_risk');
    const { dialog, ack, blocking, cancel } = riskDialog(item);
    fireEvent.click(ack);
    fireEvent.click(blocking);

    fireEvent.keyDown(cancel, { key: 'Escape', keyCode: 229 });
    fireEvent.keyDown(cancel, { key: 'Escape', isComposing: true });
    expect(within(item).getByRole('alertdialog')).toBe(dialog);

    fireEvent.keyDown(cancel, { key: 'Escape' });
    expect(within(item).queryByRole('alertdialog')).toBeNull();
    expect(item.getAttribute('data-exhaustion')).toBe('halt_for_user');
    expect(policyOf(item, GATE_POLICY_NAME).value).toBe('halt_for_user');
    expect(within(item).queryByTestId('gate-risk-ack')).toBeNull();
    expect(messageText(editor)).toBe('已取消带风险放行：轮次用尽后仍暂停等待人工');
    // 门禁本来就是暂停策略：取消不产生修改
    expect(editor.getAttribute('data-dirty')).toBe('false');
  });

  it('载入未完成风险确认的「带风险放行」：保存被拦截；「完成风险确认」后按 Esc 回退为 halt_for_user 并清除 riskAck', async () => {
    const editor = renderEditor(
      pipeline([gate({ onExhausted: 'accept_with_risk', riskAck: { acknowledgedByUser: false, includeBlocking: true } })]),
    );
    const item = gateItem(editor);
    const pending = within(item).getByTestId('gate-risk-ack');
    expect(pending.classList.contains('is-unacked')).toBe(true);
    expect(pending.textContent).toContain('尚未确认风险（运行时按暂停处理）');

    fireEvent.click(within(editor).getByRole('button', { name: '保存编排' }));
    expect(within(editor).getByRole('alert').textContent).toContain('尚未完成风险确认');
    expect(fake.ipc.workflowSave).not.toHaveBeenCalled();

    fireEvent.click(within(item).getByRole('button', { name: '完成风险确认' }));
    const { ack, blocking, cancel } = riskDialog(item);
    // 未完成的旧确认不会预先勾选
    expect([ack.checked, blocking.checked]).toEqual([false, false]);
    fireEvent.keyDown(cancel, { key: 'Escape' });

    expect(within(item).queryByRole('alertdialog')).toBeNull();
    expect(item.getAttribute('data-exhaustion')).toBe('halt_for_user');
    expect(within(item).queryByTestId('gate-risk-ack')).toBeNull();
    const saved = await saveAndSettle(editor, 1);
    expect(saved.gates[0]).toEqual(gate());
    expect('riskAck' in saved.gates[0]).toBe(false);
  });

  it('画布徽标按运行时实际生效的策略显示：已确认的带风险放行 vs 未确认（按暂停处理）', () => {
    const acked = gate({ id: 'g-acked', onExhausted: 'accept_with_risk', riskAck: { acknowledgedByUser: true, includeBlocking: true } });
    render(<CustomDagView template={pipeline([acked])} mode="blueprint" />);
    let badge = gateBadge('g-acked');
    expect(badge.getAttribute('data-exhaustion')).toBe('accept_with_risk');
    expect(badge.classList.contains('policy-accept_with_risk')).toBe(true);
    expect(badge.querySelector('[data-gate-policy]')?.textContent).toBe('带风险放行');
    expect(badge.getAttribute('title')).toContain('已确认风险 · 连带忽略阻塞级问题');
    cleanup();

    const unacked = gate({ id: 'g-unacked', onExhausted: 'accept_with_risk' });
    render(<CustomDagView template={pipeline([unacked])} mode="blueprint" />);
    badge = gateBadge('g-unacked');
    expect(badge.getAttribute('data-exhaustion')).toBe('halt_for_user');
    expect(badge.querySelector('[data-gate-policy]')?.textContent).toBe('耗尽暂停');
    expect(badge.getAttribute('title')).toContain('尚未完成风险确认');
  });
});

/* ───────────────────────── maxRounds = 0（不限） ───────────────────────── */

describe('maxRounds = 0（不限）', () => {
  it('模型：「不限」文案、徽标与成本 / 人工监督提醒', () => {
    expect(GATE_UNLIMITED_NOTE).toContain('成本');
    expect(GATE_UNLIMITED_NOTE).toContain('人工监督');
    expect(gateRoundsText(0)).toBe('不限');
    expect(gateRoundsText(3)).toBe('3 轮');
    expect(gateBadgeText({ maxRounds: 0 }, '方案设计', null)).toBe('退回 方案设计 · 不限轮');
    expect(gateBadgeText({ maxRounds: 0 }, '方案设计', 4)).toBe('退回 方案设计 · 已第 4 轮 / 不限');
    expect(gateHint(gate({ maxRounds: 0 }))).toContain(GATE_UNLIMITED_NOTE);
    expect(gateHint(gate())).not.toContain(GATE_UNLIMITED_NOTE);
  });

  it('编辑器：新建区与门禁列表显示「不限」并附成本与人工监督提醒；清空输入不被当成不限；保存为 0', async () => {
    const editor = renderEditor(pipeline());
    const rounds = within(editor).getByRole('spinbutton', { name: '最大退回轮数' }) as HTMLInputElement;
    fireEvent.change(rounds, { target: { value: '0' } });
    expect(rounds.value).toBe('0');
    expect(rounds.getAttribute('aria-valuetext')).toBe('不限');
    expect(within(editor).getByTestId('new-gate-unlimited').textContent).toBe('不限');
    const note = within(editor).getByTestId('new-gate-cost-note');
    expect(note.getAttribute('role')).toBe('note');
    expect(note.textContent).toContain('不限退回轮次');
    expect(note.textContent).toContain(GATE_UNLIMITED_NOTE);

    // 改为 3 轮后提醒消失；清空输入保持 3 轮（不会误变成 0 = 不限）
    fireEvent.change(rounds, { target: { value: '3' } });
    expect(within(editor).queryByTestId('new-gate-unlimited')).toBeNull();
    expect(within(editor).queryByTestId('new-gate-cost-note')).toBeNull();
    fireEvent.change(rounds, { target: { value: '' } });
    expect(rounds.getAttribute('aria-valuetext')).toBe('3 轮');
    expect(within(editor).queryByTestId('new-gate-unlimited')).toBeNull();
    fireEvent.change(rounds, { target: { value: '0' } });

    // 不限轮时风险确认额外提示「轮次不会用尽」
    prepareNewGate(editor);
    select(editor, '耗尽策略', 'accept_with_risk');
    const risk = riskDialog(editor);
    expect(risk.dialog.textContent).toContain('当前不限退回轮次，轮次不会用尽');
    fireEvent.click(risk.cancel);

    fireEvent.click(within(editor).getByRole('button', { name: '添加门禁' }));
    expect(messageText(editor)).toBe('已添加审阅门禁：不限退回轮次 · 耗尽后暂停等待人工（推荐）');
    const item = gateItem(editor);
    expect(item.classList.contains('is-unlimited')).toBe(true);
    const gateRounds = within(item).getByRole('spinbutton', { name: GATE_ROUNDS_NAME }) as HTMLInputElement;
    expect(gateRounds.value).toBe('0');
    expect(gateRounds.getAttribute('aria-valuetext')).toBe('不限');
    expect(within(item).getByTestId('gate-unlimited').textContent).toBe('不限');
    expect(within(item).getByTestId('gate-cost-note').textContent).toContain(GATE_UNLIMITED_NOTE);

    fireEvent.change(gateRounds, { target: { value: '2' } });
    expect(item.classList.contains('is-unlimited')).toBe(false);
    expect(within(item).queryByTestId('gate-unlimited')).toBeNull();
    expect(within(item).queryByTestId('gate-cost-note')).toBeNull();
    fireEvent.change(gateRounds, { target: { value: '0' } });
    expect(within(item).getByTestId('gate-cost-note')).toBeTruthy();

    const saved = await saveAndSettle(editor, 1);
    expect(saved.gates[0]).toMatchObject({ maxRounds: 0, onExhausted: 'halt_for_user' });
  });

  it('CustomDagView 同步：蓝图显示「不限轮」并在提示中附成本与人工监督提醒；实时显示「已第 r 轮 / 不限」且永不触顶', () => {
    const unlimited = pipeline([gate({ maxRounds: 0 })]);
    render(<CustomDagView template={unlimited} mode="blueprint" />);
    let badge = gateBadge();
    expect(badge.getAttribute('data-max-rounds')).toBe('0');
    expect(badge.classList.contains('is-unlimited')).toBe(true);
    expect(badge.querySelector('[data-gate-text]')?.textContent).toBe('退回 方案设计 · 不限轮');
    expect(badge.querySelector('[data-gate-policy]')?.textContent).toBe('耗尽暂停');
    expect(badge.getAttribute('title')).toContain(GATE_UNLIMITED_NOTE);
    expect(badge.getAttribute('aria-label')).toContain('退回 方案设计 · 不限轮');
    expect(badge.getAttribute('aria-label')).toContain('人工监督');
    cleanup();

    render(<CustomDagView template={unlimited} mode="live" steps={ROUND_TWO_STEPS} />);
    badge = gateBadge();
    expect(badge.querySelector('[data-gate-text]')?.textContent).toBe('退回 方案设计 · 已第 2 轮 / 不限');
    expect(badge.classList.contains('is-limit')).toBe(false);
    cleanup();

    // 对照：2 轮上限的门禁在第 2 轮触顶
    render(<CustomDagView template={pipeline([gate()])} mode="live" steps={ROUND_TWO_STEPS} />);
    badge = gateBadge();
    expect(badge.querySelector('[data-gate-text]')?.textContent).toBe('退回 方案设计 · 2 / 2 轮');
    expect(badge.classList.contains('is-limit')).toBe(true);
    expect(badge.classList.contains('is-unlimited')).toBe(false);
    expect(badge.getAttribute('title')).not.toContain(GATE_UNLIMITED_NOTE);
  });
});

/* ───────────────────────── 旧模板 continue 迁移 ───────────────────────── */

describe('旧模板「continue」迁移', () => {
  it('模型：continue → halt_for_user（清除随之失效的 riskAck）；无旧值时原样返回；废弃值不会被保存', () => {
    const legacy = gate({ onExhausted: 'continue', riskAck: { acknowledgedByUser: true, includeBlocking: true } });
    const other = gate({ id: 'other', maxRounds: 3 });
    const source = { gates: [legacy, other] };
    expect(legacyExhaustionGates(source)).toEqual(['check-design']);
    expect(effectiveExhaustion(legacy)).toBe('halt_for_user');
    expect(gateHint(legacy)).toContain('已废弃');

    const { template, migrated } = migrateLegacyGates(source);
    expect(migrated).toEqual(['check-design']);
    expect(template.gates[0]).toEqual(gate());
    expect('riskAck' in template.gates[0]).toBe(false);
    expect(template.gates[1]).toBe(other);
    expect(source.gates[0].onExhausted).toBe('continue');

    const clean = { gates: [other] };
    expect(migrateLegacyGates(clean).template).toBe(clean);
    expect(migrateLegacyGates(clean).migrated).toEqual([]);
    expect(gatesForSave([legacy, other]).map((item) => item.onExhausted)).toEqual(['halt_for_user', 'halt_for_user']);
    expect(editorProblem(pipeline([legacy]))).toBe(
      '审阅门禁 「交叉审阅」→「方案设计」 仍使用已废弃的「耗尽后按当前结果继续」策略，请重新选择耗尽策略',
    );
  });

  it('编辑器载入即迁移：横幅提示并自动转为 halt_for_user（视为未保存修改）；保存后写回暂停策略且不带 riskAck', async () => {
    const editor = renderEditor(
      pipeline([gate({ onExhausted: 'continue', riskAck: { acknowledgedByUser: true, includeBlocking: true } })]),
    );
    const banner = within(editor).getByTestId('legacy-exhaustion-notice');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('已自动迁移 1 个审阅门禁的耗尽策略');
    expect(banner.textContent).toContain(GATE_LEGACY_NOTE);
    expect(banner.textContent).toContain('涉及：「交叉审阅」→「方案设计」');
    expect(banner.textContent).toContain('请点击「保存编排」同步本次迁移');
    expect(editor.getAttribute('data-dirty')).toBe('true');

    const item = gateItem(editor);
    expect(item.getAttribute('data-exhaustion')).toBe('halt_for_user');
    expect(policyOf(item, GATE_POLICY_NAME).value).toBe('halt_for_user');
    expect(Array.from(policyOf(item, GATE_POLICY_NAME).options).map((option) => option.value)).toEqual(['halt_for_user', 'accept_with_risk']);
    expect(within(item).queryByTestId('gate-risk-ack')).toBeNull();

    // 关闭横幅不影响迁移结果
    fireEvent.click(within(banner).getByRole('button', { name: '关闭迁移提示' }));
    expect(within(editor).queryByTestId('legacy-exhaustion-notice')).toBeNull();
    expect(editor.getAttribute('data-dirty')).toBe('true');

    const saved = await saveAndSettle(editor, 1);
    expect(saved.gates).toEqual([gate()]);
    expect('riskAck' in saved.gates[0]).toBe(false);
    expect(messageText(editor)).toBe(SAVED_TEXT);
  });

  it('画布：蓝图提示旧策略并按暂停显示；「编辑流程」载入时横幅提示迁移，保存后横幅与画布提示一并消失', async () => {
    const legacy = pipeline([gate({ onExhausted: 'continue' })], 'wf-legacy', '旧版评审流程');
    seedWorkflows([OFFICIAL, legacy], legacy.id);
    render(<TopologyCanvas />);

    const note = screen.getByTestId('cdag-legacy-note');
    expect(note.getAttribute('role')).toBe('note');
    expect(note.textContent).toContain('1 个审阅门禁使用已废弃的「耗尽后按当前结果继续」策略');
    expect(note.textContent).toContain('自动迁移');
    const badge = gateBadge();
    expect(badge.getAttribute('data-exhaustion')).toBe('halt_for_user');
    expect(badge.classList.contains('is-legacy')).toBe(true);
    expect(badge.querySelector('[data-gate-policy]')?.textContent).toBe('耗尽暂停');
    expect(badge.getAttribute('title')).toContain('已废弃');

    const toolbar = screen.getByRole('toolbar', { name: '编排模板' });
    fireEvent.click(within(toolbar).getByRole('button', { name: '编辑流程' }));
    const editor = await screen.findByRole('region', { name: '编辑流程' }, LAZY);
    expect(within(editor).getByTestId('legacy-exhaustion-notice').textContent).toContain('已自动迁移 1 个审阅门禁的耗尽策略');
    expect(gateItem(editor).getAttribute('data-exhaustion')).toBe('halt_for_user');

    const saved = await saveAndSettle(editor, 1);
    expect(saved.id).toBe('wf-legacy');
    expect(saved.gates).toEqual([gate()]);
    expect(within(editor).queryByTestId('legacy-exhaustion-notice')).toBeNull();

    fireEvent.click(within(screen.getByRole('toolbar', { name: '编排模板' })).getByRole('button', { name: '退出编辑' }));
    expect(screen.getByRole('group', { name: '自定义编排拓扑 · 3 个节点' })).toBeTruthy();
    expect(screen.queryByTestId('cdag-legacy-note')).toBeNull();
    expect(gateBadge().classList.contains('is-legacy')).toBe(false);
  });
});

/* ───────────────────────── 源码约束 ───────────────────────── */

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

/** 与 custom-workflow-editor.test.tsx 相同：node 内置模块以非字面量说明符动态导入。 */
async function readSource(rel: string): Promise<string> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const url = (await import(/* @vite-ignore */ urlSpec)) as NodeUrl;
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

const HEX_LITERAL = new RegExp('#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![0-9a-z_-])', 'i');
const FUNC_LITERAL = new RegExp('\\b(?:rg' + 'ba?|hs' + 'la?)\\s*\\(', 'i');
/** 内部编号与禁止词（拆开拼接，避免本文件自身命中）。 */
const FORBIDDEN = new RegExp(['local' + '-win', 'mac' + '-1(?![0-9])', 'mac' + '-bridge', 'sync' + '-console', 'U' + '-01'].join('|'));

const GATE_SOURCES: readonly string[] = [
  '../WorkflowEditor.tsx',
  '../CustomDagView.tsx',
  '../workflowModel.ts',
  '../../../lib/workflowGraph.ts',
  '../../../styles/canvas.css',
  '../../../styles/workflow-editor.css',
  './custom-workflow-editor.test.tsx',
  './review-gate-config.test.tsx',
];

describe('评审门禁 · 源码约束', () => {
  it.each(GATE_SOURCES)('零颜色字面量（FA-01）、不含内部编号或禁止词：%s', async (rel) => {
    const source = await readSource(rel);
    expect(source.length).toBeGreaterThan(500);
    const lines = source.split(/\r?\n/);
    expect(lines.filter((line) => HEX_LITERAL.test(line) || FUNC_LITERAL.test(line))).toEqual([]);
    expect(lines.filter((line) => FORBIDDEN.test(line))).toEqual([]);
  });
});
