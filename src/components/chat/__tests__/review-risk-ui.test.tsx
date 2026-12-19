/**
 * 评审门禁耗尽决策与「带风险通过」展示（M0-F03）单测。
 *
 * 覆盖：
 * - D4PlanDispute（评审门禁耗尽暂停 · DAG 运行时）：选项与后端一一对应并换成自然中文；`Replan` 不可用时列出禁用原因
 *   （英文原因换成固定中文说明，中文原因原样并补充固定上限）；`AuthorizeExtraRound` 完整呈现且不显示 effort 勾选项；
 *   采纳当前结果（含阻塞级问题）需二次确认并给出带风险说明；对照 R3 熔断卡：「授权追加」不可用时 effort 勾选项一并禁用；
 * - TaskFlowCard：`TaskCardView.riskFlags` 非空时，任务卡列表项（卡头）显示「带风险通过」徽标，详情区逐条自然中文说明；
 *   同义标记合并、未收录标记合并为「其他风险标记」且不暴露内部编码；编排汇报块的任务卡列表与事实条同步；
 *   决策卡卡头引用同一徽标；越界产出经逐项确认强制合入后，合入回执逐项标注「强制越界合入」，风险详情以自然中文说明；
 * - 源码约束：相关文件零颜色字面量、不含内部编号或禁止词。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件与测试都不直接引用开发态 mock 目录，G0）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DecisionChoiceKind,
  DecisionOption,
  DecisionView,
  OrchestrationRunView,
  Project,
  SpanView,
  TaskCardView,
  TurnView,
} from '../../../ipc/types';
import { resetArtifactStore } from '../../../state/artifacts';
import { resetChatStore } from '../../../state/chat';
import { resetOrchestrationStore, useOrchestrationStore } from '../../../state/orchestration';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { useToastStore } from '../../../state/toast';
import { resetUiStore } from '../../../state/ui';
import { T3_ACKNOWLEDGE } from '../../common/ConfirmGate';
import { ACCEPT_BLOCKING_RISK, DecisionCard, EFFORT_MAX_LABEL } from '../DecisionCard';
import { DECISION_KIND_LABEL, decisionOptionLabel, disabledReasonHint, disabledReasonText } from '../decisionMeta';
import { MASKED, maskCredentials, readVerifyFailure, readVerifyProfile } from '../decisionPayload';
import {
  EXEC_STATE_LABEL,
  EXEC_STATE_ORDER,
  RISK_PASS_LABEL,
  cardTallyText,
  execStateTone,
  hasRiskPass,
  isActiveExecState,
  riskFlagItems,
  riskFlagsOf,
} from '../orchMeta';
import { FORCE_MERGE_PHRASE } from '../SandboxMergeReview';
import { MERGE_RECEIPT_TEXT, TaskFlowCard } from '../TaskFlowCard';
import { TurnList } from '../TurnList';

const fake = vi.hoisted(() => ({
  beforeChunkImport: vi.fn(),
  ipc: {
    sessionDetail: vi.fn(),
    transcriptPage: vi.fn(),
    spanToolEvents: vi.fn(),
    orchGet: vi.fn(),
    orchDecide: vi.fn(),
    orchInterrupt: vi.fn(),
    projectWriteLockStatus: vi.fn(),
    projectWorktreeList: vi.fn(),
    sandboxMergePreview: vi.fn(),
    sandboxMergeOutputs: vi.fn(),
    sandboxArtifactRead: vi.fn(),
    artifactRead: vi.fn(),
    cliProbe: vi.fn(),
    projectUpdate: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', async (importOriginal) => ({
  ipc: fake.ipc,
  // 合入审阅的预览 / 恢复作用域沿用真实实现（纯函数，不触发任何 IPC）
  createIpcScope: (await importOriginal<typeof import('../../../ipc/client')>()).createIpcScope,
  getIpcBackendEpoch: () => 0,
  subscribeIpcBackendEpoch: () => () => undefined,
  invokeGuardedCommand: (_cmd: string, req: unknown) => fake.ipc.sandboxMergeOutputs(req),
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

vi.mock('../../common/lazyChunk', async (importOriginal) => {
  const { lazyChunk } = await importOriginal<typeof import('../../common/lazyChunk')>();
  return { lazyChunk: <T,>(importer: () => Promise<T>) => lazyChunk(async () => {
    await fake.beforeChunkImport();
    return importer();
  }) };
});

/* ───────────────────────── 夹具 ───────────────────────── */

const T0 = Date.UTC(2026, 11, 4, 2, 0, 0);
const RUN_ID = 'orch-gate';
const DECISION_ID = 'dec-gate';
const GATE_TITLE = '评审门禁「交叉审阅」已达退回上限（2/2 轮）';

const PROJECT: Project = {
  id: 'p-1',
  name: 'demo-workspace',
  rootPath: 'D:\\work\\demo-workspace',
  uiCollapsed: false,
  sortOrder: 0,
  createdAt: 0,
  remoteProjectId: null,
};

function card(overrides: Partial<TaskCardView> = {}): TaskCardView {
  return {
    id: 'card-1',
    cardKey: 'TC-01',
    seq: 1,
    revision: 1,
    title: '补齐契约回读验收',
    goal: '验证运行期和重载后的过程事件一致',
    writeScope: ['docs/'],
    acceptance: ['逐字段核对 IPC 负载'],
    dependsOn: [],
    effortHint: 'high',
    stage: 'dispatched',
    r2Result: 'passed',
    r2Note: null,
    execState: 'passed',
    attempts: 1,
    r3Limit: 2,
    r3ExtraRounds: 0,
    outputs: [],
    updatedAt: T0,
    rev: 1,
    ...overrides,
  };
}

function option(
  choice: DecisionOption['choice'],
  label: string,
  recommended = false,
  requiresConfirm = false,
  disabledReason: string | null = null,
): DecisionOption {
  return { choice, label, recommended, requiresConfirm, disabledReason };
}

/** DAG 运行时评审门禁耗尽暂停下发的选项（英文 label / 禁用原因，由前端换成自然中文）。 */
const GATE_PAUSE_OPTIONS: DecisionOption[] = [
  option('accept_current', 'Accept current result', false, true),
  option('authorize_extra_round', 'Authorize one more review round', true),
  option('retry_step', 'Reset rounds and review again'),
  option('replan', 'Replan', false, false, 'Replan limit reached'),
  option('stop', 'Stop', false, true),
];

function decision(overrides: Partial<DecisionView> = {}): DecisionView {
  return {
    id: DECISION_ID,
    kind: 'd4_plan_dispute',
    state: 'pending',
    taskCardId: 'card-1',
    stepId: null,
    anchorSpanId: null,
    title: GATE_TITLE,
    context: '审阅仍要求修改：缺少**重载后**的比对日志。',
    options: GATE_PAUSE_OPTIONS,
    choice: null,
    note: null,
    createdAt: T0 + 50_000,
    resolvedAt: null,
    rev: 1,
    ...overrides,
  };
}

function run(overrides: Partial<OrchestrationRunView> = {}): OrchestrationRunView {
  return {
    id: RUN_ID,
    sessionId: 's-1',
    turnId: 't-gate',
    projectId: 'p-1',
    state: 'completed',
    resumeState: null,
    mode: 'auto',
    execution: 'sandbox',
    writeIsolation: 'write_lock',
    triage: { level: 'L3', scoreX10: 86, reasons: ['跨模块改动'], band: 'clear', llmReviewed: false, llmSpanId: null },
    route: [{ slot: null, seat: null, adjustments: [], role: 'controller', alias: 'hydrogen', effort: 'low', node: 'dev-box', runner: 'local', source: 'default', adjustment: null }],
    routeAdjustments: [],
    smdp: null,
    review: { master: true, r1: true, r2: true, r3: true, r3Limit: 2 },
    aliasesRevision: 'rev-1',
    steps: [],
    taskCards: [],
    reviews: [],
    decisions: [],
    summarySpanId: null,
    replanCount: 1,
    queuedDecisionCount: 0,
    createdAt: T0,
    updatedAt: T0,
    endedAt: null,
    errorCode: null,
    errorMessage: null,
    rev: 5,
    ...overrides,
  };
}

/** 评审门禁耗尽暂停：任务卡处于评审中，等待用户拍板。 */
function gatePauseRun(options: DecisionOption[] = GATE_PAUSE_OPTIONS): OrchestrationRunView {
  return run({
    state: 'awaiting_decision',
    resumeState: 'execution',
    taskCards: [card({ execState: 'reviewing', attempts: 3 })],
    decisions: [decision({ options })],
  });
}

/** orch_decide 成功后的快照：决策已处理，任务卡按 `cardPatch` 更新。 */
function resolvedRun(current: OrchestrationRunView, choice: DecisionChoiceKind, cardPatch: Partial<TaskCardView> = {}): OrchestrationRunView {
  return {
    ...current,
    state: 'execution',
    resumeState: null,
    rev: current.rev + 1,
    taskCards: current.taskCards.map((item) => ({ ...item, ...cardPatch })),
    decisions: current.decisions.map((item) => ({ ...item, state: 'resolved' as const, choice, resolvedAt: T0 + 60_000, rev: item.rev + 1 })),
  };
}

function turnFor(target: OrchestrationRunView, spans: SpanView[], overrides: Partial<TurnView> = {}): TurnView {
  return {
    id: target.turnId,
    seq: 1,
    userPrompt: '按自定义评审流程交付契约回读验收。',
    refs: [],
    createdAt: T0,
    replyText: null,
    spans,
    replySpanId: target.summarySpanId,
    orchestration: {
      runId: target.id,
      state: target.state,
      level: target.triage?.level ?? null,
      pendingDecisionId: target.decisions.find((item) => item.state === 'pending')?.id ?? null,
    },
    ...overrides,
  };
}

function seedRuns(...runs: OrchestrationRunView[]): void {
  for (const item of runs) useOrchestrationStore.getState().applyRunEvent(item);
}

/** 决策卡订阅 store 中的 run（提交后自动换成最新快照）。 */
function DecisionHarness() {
  const current = useOrchestrationStore((state) => state.runs[RUN_ID]);
  if (!current) return null;
  return <DecisionCard run={current} decision={current.decisions[0]} card={current.taskCards[0] ?? null} />;
}

function decisionCardEl(): HTMLElement {
  const el = document.querySelector<HTMLElement>('.decision-card');
  if (!el) throw new Error('决策卡未渲染');
  return el;
}

function optionButtons(el: HTMLElement): HTMLButtonElement[] {
  return within(within(el).getByRole('group', { name: '决策选项' })).getAllByRole('button') as HTMLButtonElement[];
}

function describedBy(el: Element): HTMLElement {
  const target = document.getElementById(el.getAttribute('aria-describedby') ?? '');
  if (!target) throw new Error('aria-describedby 未关联到说明');
  return target;
}

function newDecision(kind: DecisionView['kind'], context: unknown, options: DecisionOption[]): DecisionView {
  return decision({ kind, context: JSON.stringify(context), options });
}

/**
 * 后端 approval/service.rs 的真实 SeatChallenge（camelCase）：`rule` 为 Option<PlacementRule> 对象（不是字符串），
 * `seat` 为 ExecutionSeat，未实测能力用 model / sandbox 代码，且不携带候选席位。
 */
function seatChallenge(patch: Record<string, unknown> = {}, seatPatch: Record<string, unknown> = {}) {
  return {
    runId: RUN_ID, cardKey: 'TC-01', nodeId: 'exec', slot: 'executor',
    seat: { executableId: 'codex', aliasId: 'gpt-codex', effort: 'high', deviceId: 'mac-mini', ...seatPatch },
    provider: 'openai', model: 'gpt-5-codex',
    rule: {
      id: 'rule-remote-codex', enabled: true, selector: { executable: 'codex', deviceScope: { device: 'mac-mini' } },
      effect: 'confirm', origin: 'user', reason: '远端设备需人工确认',
    },
    reason: 'placement_confirm', unverified: ['model'],
    ...patch,
  };
}

const VERIFY_LOG_LIMIT = 16 * 1024;

/**
 * 按后端 verification/log.rs 的契约信封封装验证日志：正文转义 & < >、每行以换行结尾；超出 16 KiB 时首行标注截断，
 * 并在 UTF-8 字符边界处裁剪，保证整个信封不超过 16 KiB。只有这种信封才会被界面视为「已脱敏裁剪」。
 */
function verifierLog(text: string): string {
  const open = '<verifier-log untrusted="true">\n';
  const close = '</verifier-log>';
  const body = `${text.replace(/[&<>]/g, (char) => (char === '&' ? '&amp;' : char === '<' ? '&lt;' : '&gt;'))}\n`;
  const encoder = new TextEncoder();
  if (encoder.encode(open + body + close).length <= VERIFY_LOG_LIMIT) return open + body + close;
  const omitted = '[Log or affected files truncated]\n';
  const room = new Uint8Array(VERIFY_LOG_LIMIT - encoder.encode(open + omitted + close).length - 1);
  const { written } = encoder.encodeInto(body, room);
  return `${open}${omitted}${new TextDecoder().decode(room.subarray(0, written))}\n${close}`;
}

function modernRun(item: DecisionView): OrchestrationRunView {
  return run({ state: 'awaiting_decision', resumeState: 'execution', decisions: [item] });
}

async function renderModern(current: OrchestrationRunView): Promise<HTMLElement> {
  seedRuns(current);
  render(<DecisionHarness />);
  await screen.findByRole('group', { name: '决策选项' });
  return decisionCardEl();
}

function modernChoice(el: HTMLElement, choice: DecisionChoiceKind): HTMLButtonElement {
  const button = optionButtons(el).find((element) => element.dataset.choice === choice);
  if (!button) throw new Error(`Missing choice: ${choice}`);
  return button;
}

const BOTH_RISKS = '评审轮次用尽后带风险放行、已连带忽略阻塞级问题';

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
  resetChatStore();
  resetWorkspaceStore();
  useWorkspaceStore.setState({ activeProjectId: PROJECT.id, activeSessionId: run().sessionId });
  resetUiStore();
  resetArtifactStore();
  resetOrchestrationStore();
  useToastStore.getState().clear();
  fake.ipc.transcriptPage.mockImplementation(async () => ({ lines: [], lastSeq: -1, eof: true }));
  fake.ipc.orchGet.mockImplementation(async () => {
    throw { code: 'NOT_FOUND', message: 'run not found', retryable: false };
  });
  fake.ipc.spanToolEvents.mockImplementation(async () => ({ items: [], nextCursor: null, truncated: false }));
  fake.ipc.projectWorktreeList.mockResolvedValue([]);
  fake.ipc.projectWriteLockStatus.mockResolvedValue({ projectId: PROJECT.id, activeRunId: null });
});

afterEach(() => {
  cleanup();
  resetChatStore();
  resetOrchestrationStore();
  resetWorkspaceStore();
  resetArtifactStore();
  useToastStore.getState().clear();
});

/* ───────────────────────── 纯函数 ───────────────────────── */

describe('orchMeta · 风险标记与评审门禁选项文案', () => {
  it('riskFlagsOf / hasRiskPass / riskFlagItems：去空白去重、同义标记合并、未收录标记合并为「其他风险标记」', () => {
    expect(RISK_PASS_LABEL).toBe('带风险通过');
    expect(riskFlagsOf(null)).toEqual([]);
    expect(riskFlagsOf(card())).toEqual([]);
    expect(riskFlagsOf({ riskFlags: [' review_risk_accepted ', 'review_risk_accepted', '', '   ', 'blocking_ignored'] })).toEqual([
      'review_risk_accepted',
      'blocking_ignored',
    ]);
    expect(hasRiskPass(card())).toBe(false);
    expect(hasRiskPass(card({ riskFlags: ['  '] }))).toBe(false);
    expect(hasRiskPass(card({ riskFlags: ['unverified'] }))).toBe(true);

    const items = riskFlagItems(['accept_with_risk', 'review_risk_accepted', 'Exhausted_Accept_With_Risk', 'BLOCKING_IGNORED', 'x_internal_flag', 'another_code']);
    expect(items.map(({ key, label, known }) => ({ key, label, known }))).toEqual([
      { key: 'accept_with_risk', label: '评审轮次用尽后带风险放行', known: true },
      { key: 'blocking_ignored', label: '已连带忽略阻塞级问题', known: true },
      { key: 'other', label: '其他风险标记 2 项', known: false },
    ]);
    expect(items.every((item) => item.detail.trim() !== '')).toBe(true);
    expect(riskFlagItems(['x_internal_flag']).map((item) => item.label)).toEqual(['其他风险标记']);
    expect(JSON.stringify(riskFlagItems(['x_internal_flag']))).not.toContain('x_internal_flag');

    expect(cardTallyText([card({ riskFlags: ['unverified'] }), card({ id: 'card-2' })])).toBe('2 张 · 已通过 2 · 带风险通过 1');
    expect(cardTallyText([card()])).toBe('1 张 · 已通过 1');
  });

  it('评审门禁暂停（D4）：英文 label / 禁用原因换成自然中文，中文原样保留；R3 追加上限只适用于 R3 熔断卡', () => {
    expect(GATE_PAUSE_OPTIONS.map((item) => decisionOptionLabel('d4_plan_dispute', item))).toEqual([
      '采纳当前结果',
      '授权追加一轮评审',
      '清零轮次后重新评审',
      '重新规划',
      '停止编排',
    ]);
    expect(decisionOptionLabel('d4_plan_dispute', { choice: 'replan', label: '重新规划方案' })).toBe('重新规划方案');
    expect(decisionOptionLabel('r3_fuse', { choice: 'authorize_extra_round', label: 'Authorize extra round' })).toBe('授权追加 1 轮 R3');

    expect(disabledReasonText('d4_plan_dispute', { choice: 'replan', disabledReason: 'Replan limit reached' })).toBe('每次编排最多重新规划 1 次');
    expect(disabledReasonText('d4_plan_dispute', { choice: 'replan', disabledReason: '本次编排已重新规划过 1 次' })).toBe(
      '本次编排已重新规划过 1 次',
    );
    expect(disabledReasonText('d4_plan_dispute', { choice: 'replan', disabledReason: null })).toBeNull();
    expect(disabledReasonText('d4_plan_dispute', { choice: 'replan', disabledReason: '  ' })).toBeNull();
    expect(disabledReasonText('d4_plan_dispute', { choice: 'authorize_extra_round', disabledReason: 'already authorized' })).toBe(
      '该选项当前不可用（编排器未给出中文说明）',
    );
    expect(disabledReasonText('r3_fuse', { choice: 'authorize_extra_round', disabledReason: 'exhausted' })).toBe('R3 额外轮次最多追加 2 轮');
    expect(disabledReasonHint('d4_plan_dispute', 'authorize_extra_round')).toBeNull();
    expect(disabledReasonHint('d4_plan_dispute', 'replan')).toBe('每次编排最多重新规划 1 次');
  });
});

/* ───────────────────────── D4PlanDispute ───────────────────────── */

describe('DecisionCard · D4PlanDispute（评审门禁耗尽暂停）', () => {
  it('完整呈现 Replan（禁用原因）与 AuthorizeExtraRound；追加一轮不带 effort，提交后显示审计回执', async () => {
    const current = gatePauseRun();
    seedRuns(current);
    fake.ipc.orchDecide.mockImplementation(async () => resolvedRun(current, 'authorize_extra_round'));
    render(<DecisionHarness />);
    const el = decisionCardEl();
    expect(el.getAttribute('data-decision-kind')).toBe('d4_plan_dispute');
    expect(el.querySelector('.dc-kind')?.textContent).toBe('D4 方案分歧');
    expect(within(el).getByTestId('decision-title').textContent).toBe(`Awaiting decision · ${GATE_TITLE}`);

    const buttons = optionButtons(el);
    expect(buttons.map((button) => [button.dataset.choice, button.textContent?.replace('推荐', '')])).toEqual([
      ['accept_current', '采纳当前结果'],
      ['authorize_extra_round', '授权追加一轮评审'],
      ['retry_step', '清零轮次后重新评审'],
      ['replan', '重新规划'],
      ['stop', '停止编排'],
    ]);
    const group = within(el).getByRole('group', { name: '决策选项' });
    expect(group.textContent).not.toMatch(/[A-Za-z]{3,}/);

    // AuthorizeExtraRound：可选、推荐（实心主按钮）
    const authorize = buttons[1];
    expect(authorize.disabled).toBe(false);
    expect(authorize.dataset.recommended).toBe('true');
    expect(authorize.classList.contains('btn-solid')).toBe(true);
    expect(authorize.textContent).toContain('推荐');

    // Replan：禁用，原因经 aria-describedby 关联；英文原因换成固定中文说明，不重复补充
    const replan = buttons[3];
    expect(replan.disabled).toBe(true);
    expect(replan.title).toBe('每次编排最多重新规划 1 次');
    const reasons = within(el).getByRole('list', { name: '不可用选项说明' });
    expect(within(reasons).getAllByRole('listitem')).toHaveLength(1);
    const reason = describedBy(replan);
    expect(reasons.contains(reason)).toBe(true);
    expect(reason.textContent).toBe('重新规划：每次编排最多重新规划 1 次');
    expect(reason.querySelector('.dc-reason-hint')).toBeNull();
    expect(el.textContent).not.toContain('Replan limit reached');

    // 评审门禁的追加一轮不涉及 effort：不显示 effort 勾选项
    expect(within(el).queryByRole('checkbox')).toBeNull();
    expect(el.textContent).not.toContain(EFFORT_MAX_LABEL);

    // 逐条说明各选项后果
    const notes = within(el).getByTestId('decision-option-notes');
    expect(notes.getAttribute('aria-label')).toBe('选项说明');
    expect([...notes.querySelectorAll('li')].map((item) => item.getAttribute('data-choice'))).toEqual([
      'accept_current',
      'authorize_extra_round',
      'retry_step',
      'replan',
      'stop',
    ]);
    expect(notes.querySelector('[data-choice="authorize_extra_round"]')?.textContent).toContain('不清零轮次计数');
    expect(notes.querySelector('[data-choice="retry_step"]')?.textContent).toContain('清零该门禁的已用轮次');
    expect(notes.querySelector('[data-choice="replan"]')?.textContent).toContain('每次编排最多 1 次');

    fireEvent.click(replan);
    expect(fake.ipc.orchDecide).not.toHaveBeenCalled();

    fireEvent.click(authorize);
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1));
    expect(fake.ipc.orchDecide).toHaveBeenCalledWith({
      requestId: expect.any(String),
      runId: RUN_ID,
      decisionId: DECISION_ID,
      rev: 1,
      choice: 'authorize_extra_round',
    });
    await waitFor(() => expect(screen.getByTestId('decision-receipt').textContent).toContain('授权追加一轮评审'));
    expect(screen.queryByRole('group', { name: '决策选项' })).toBeNull();
  });

  it('中文禁用原因原样显示并补充固定上限；AuthorizeExtraRound 不可用时同样列出原因（不套用 R3 追加上限）', () => {
    const options = [
      option('accept_current', '采纳当前结果（带风险）', false, true),
      option('authorize_extra_round', 'Authorize one more review round', true, false, 'extra round already authorized'),
      option('replan', '重新规划方案', false, false, '本次编排已重新规划过 1 次'),
      option('stop', 'Stop', false, true),
    ];
    seedRuns(gatePauseRun(options));
    render(<DecisionHarness />);
    const el = decisionCardEl();
    const buttons = optionButtons(el);
    expect(buttons.map((button) => button.textContent?.replace('推荐', ''))).toEqual([
      '采纳当前结果（带风险）',
      '授权追加一轮评审',
      '重新规划方案',
      '停止编排',
    ]);
    const [, authorize, replan] = buttons;
    expect([authorize.disabled, replan.disabled]).toEqual([true, true]);

    const reasons = within(el).getByRole('list', { name: '不可用选项说明' });
    expect(within(reasons).getAllByRole('listitem')).toHaveLength(2);

    const authorizeReason = describedBy(authorize);
    expect(authorizeReason.textContent).toBe('授权追加一轮评审：该选项当前不可用（编排器未给出中文说明）');
    expect(authorizeReason.querySelector('.dc-reason-hint')).toBeNull();
    expect(el.textContent).not.toContain('R3 额外轮次');
    expect(el.textContent).not.toContain('extra round already authorized');

    const replanReason = describedBy(replan);
    expect(replanReason.querySelector('.dc-reason-text')?.textContent).toBe('重新规划方案：本次编排已重新规划过 1 次');
    expect(replanReason.querySelector('.dc-reason-hint')?.textContent).toBe('（每次编排最多重新规划 1 次）');
    expect(replan.title).toBe('本次编排已重新规划过 1 次');
    expect(within(el).queryByRole('checkbox')).toBeNull();
  });

  it('采纳当前结果（审阅含阻塞级问题）：二次确认给出带风险说明；处理后决策卡卡头显示「带风险通过」', async () => {
    const current = gatePauseRun();
    seedRuns(current);
    fake.ipc.orchDecide.mockImplementation(async () =>
      resolvedRun(current, 'accept_current', { execState: 'passed', riskFlags: ['review_risk_accepted', 'blocking_ignored'] }),
    );
    render(<DecisionHarness />);
    let el = decisionCardEl();
    expect(within(el).queryByTestId('risk-pass-badge')).toBeNull();
    expect(within(el).queryByTestId('decision-risk-desc')).toBeNull();

    fireEvent.click(within(el).getByRole('button', { name: '采纳当前结果' }));
    expect(fake.ipc.orchDecide).not.toHaveBeenCalled();
    const dialog = within(el).getByRole('alertdialog', { name: /采纳当前结果/ });
    expect(within(dialog).getByTestId('confirm-gate-risk').textContent).toContain(ACCEPT_BLOCKING_RISK);
    fireEvent.click(within(dialog).getByRole('button', { name: '确认提交' }));

    await waitFor(() =>
      expect(fake.ipc.orchDecide).toHaveBeenCalledWith({
        requestId: expect.any(String),
        runId: RUN_ID,
        decisionId: DECISION_ID,
        rev: 1,
        choice: 'accept_current',
      }),
    );
    await waitFor(() => expect(screen.getByTestId('decision-receipt').textContent).toContain('采纳当前结果'));
    el = decisionCardEl();
    const badge = within(el).getByTestId('risk-pass-badge');
    expect(badge.closest('.dc-head')).not.toBeNull();
    expect(badge.textContent).toContain(RISK_PASS_LABEL);
    expect(badge.getAttribute('title')).toBe(`${RISK_PASS_LABEL}：${BOTH_RISKS}`);

    // M0-F03 R1 m2：卡头徽标经 aria-describedby 关联一段视觉隐藏（.sr-only）的逐条风险说明段落，
    // 键盘与读屏用户无需悬停即可读到；说明以自然中文给出，不暴露内部编码
    expect(badge.getAttribute('role')).toBe('note');
    const desc = within(el).getByTestId('decision-risk-desc');
    expect(desc.tagName).toBe('P');
    expect(desc.classList.contains('sr-only')).toBe(true);
    expect(desc.closest('.dc-head')).toBeNull();
    expect(badge.getAttribute('aria-describedby')).toBe(desc.id);
    expect(describedBy(badge)).toBe(desc);
    expect(desc.textContent).toContain('关联任务卡 TC-01 带有风险标记，决策前请重点复核。');
    expect(desc.textContent).toContain('评审轮次用尽后带风险放行：');
    expect(desc.textContent).toContain('已连带忽略阻塞级问题：');
    expect(desc.textContent).not.toMatch(/review_risk_accepted|blocking_ignored/);
    // 决策卡已提供描述段落：徽标不再渲染自带的兜底描述
    expect(within(el).queryByTestId('risk-pass-desc')).toBeNull();
  });

  it('对照 R3 熔断卡：「授权追加」不可用时 effort 勾选项一并禁用，并关联同一条禁用原因', () => {
    const options = [
      option('authorize_extra_round', 'Authorize extra round', true, true, 'R3 extra rounds exhausted'),
      option('accept_current', '采纳当前产出（保留在沙箱）', false, true),
      option('stop', '停止', false, true),
    ];
    seedRuns(
      run({
        state: 'awaiting_decision',
        resumeState: 'execution',
        taskCards: [card({ execState: 'fused', attempts: 2 })],
        decisions: [decision({ kind: 'r3_fuse', title: 'R3 交付审查达 2/2 轮硬上限（已熔断）', options })],
      }),
    );
    render(<DecisionHarness />);
    const el = decisionCardEl();
    const authorize = within(el).getByRole('button', { name: /授权追加 1 轮 R3/ }) as HTMLButtonElement;
    expect(authorize.disabled).toBe(true);
    const effort = within(el).getByRole('checkbox', { name: EFFORT_MAX_LABEL }) as HTMLInputElement;
    expect([effort.disabled, effort.checked]).toEqual([true, false]);
    expect(effort.getAttribute('aria-describedby')).toBe(authorize.getAttribute('aria-describedby'));
    expect(describedBy(authorize).textContent).toBe('授权追加 1 轮 R3：R3 额外轮次最多追加 2 轮');
    expect(within(el).queryByTestId('decision-option-notes')).toBeNull();
  });
});

/* ───────────────────────── TaskFlowCard ───────────────────────── */

describe('TaskFlowCard · 「带风险通过」', () => {
  it('任务卡列表项（卡头）显示徽标并在悬停中列出风险条目；详情区逐条自然中文说明，不暴露内部编码', () => {
    const target = run({ taskCards: [card({ riskFlags: ['review_risk_accepted', 'blocking_ignored'] })] });
    render(<TaskFlowCard run={target} card={target.taskCards[0]} />);
    const article = screen.getByRole('article', { name: `任务卡 TC-01 补齐契约回读验收（${RISK_PASS_LABEL}）` });
    expect(article.classList.contains('has-risk')).toBe(true);
    expect(article.getAttribute('data-risk-pass')).toBe('true');

    const head = article.querySelector<HTMLElement>('.tf-head');
    if (!head) throw new Error('卡头未渲染');
    const badge = within(head).getByTestId('risk-pass-badge');
    expect(badge.textContent).toContain(RISK_PASS_LABEL);
    expect(badge.querySelector('.risk-pass-count')?.textContent).toBe('×2');
    expect(badge.getAttribute('title')).toBe(`${RISK_PASS_LABEL}：${BOTH_RISKS}`);
    expect(badge.querySelector('.sr-only')?.textContent).toBe(`（${BOTH_RISKS}）`);

    const detail = within(article).getByRole('region', { name: '风险说明' });
    expect(detail).toBe(within(article).getByTestId('card-risk-detail'));
    // M0-F03 R1 m2：徽标（role="note"）的 aria-describedby 指向详情区的说明首段（纯文本段落），而不是带 aria-label
    // 的 section——按可访问名称算法，后者的描述会退化为区域名称「风险说明」本身
    expect(badge.getAttribute('role')).toBe('note');
    const lead = within(article).getByTestId('card-risk-lead');
    expect(lead.tagName).toBe('P');
    expect(lead.id).not.toBe('');
    expect(lead.hasAttribute('aria-label')).toBe(false);
    expect(detail.contains(lead)).toBe(true);
    expect(badge.getAttribute('aria-describedby')).toBe(lead.id);
    expect(badge.getAttribute('aria-describedby')).not.toBe(detail.id);
    expect(describedBy(badge)).toBe(lead);
    expect(lead.textContent).toContain(RISK_PASS_LABEL);
    expect(lead.textContent).toContain('本卡带有以下风险标记，合入或交付前请重点复核。');
    // 调用方已提供描述段落：徽标不再渲染自带的兜底描述
    expect(within(article).queryByTestId('risk-pass-desc')).toBeNull();
    expect(detail.textContent).toContain('本卡带有以下风险标记，合入或交付前请重点复核。');
    const items = [...detail.querySelectorAll<HTMLElement>('[data-risk-flag]')];
    expect(items.map((item) => item.dataset.riskFlag)).toEqual(['review_risk_accepted', 'blocking_ignored']);
    expect(items[0].querySelector('strong')?.textContent).toBe('评审轮次用尽后带风险放行');
    expect(items[0].textContent).toContain('放行记录已写入审计');
    expect(items[1].querySelector('strong')?.textContent).toBe('已连带忽略阻塞级问题');
    expect(items[1].textContent).toContain('阻塞级问题');
    expect(article.textContent).not.toMatch(/review_risk_accepted|blocking_ignored/);
    // 流转仍只由编排器驱动：卡片没有任何签发 / 放行类按钮
    expect(within(article).queryByRole('button', { name: /放行|通过|签发/ })).toBeNull();
  });

  it('同义标记合并、未收录标记合并为「其他风险标记 N 项」，原始编码不进入 DOM', () => {
    const flags = [' accept_with_risk ', 'review_risk_accepted', 'exhausted_accept_with_risk', '', '   ', 'x_internal_flag', 'another_code', 'x_internal_flag'];
    const target = run({ taskCards: [card({ riskFlags: flags })] });
    render(<TaskFlowCard run={target} card={target.taskCards[0]} />);
    const article = screen.getByRole('article', { name: /带风险通过/ });
    const badge = within(article).getByTestId('risk-pass-badge');
    expect(badge.querySelector('.risk-pass-count')?.textContent).toBe('×2');
    expect(badge.getAttribute('title')).toBe(`${RISK_PASS_LABEL}：评审轮次用尽后带风险放行、其他风险标记 2 项`);
    const detail = within(article).getByTestId('card-risk-detail');
    const items = [...detail.querySelectorAll<HTMLElement>('[data-risk-flag]')];
    expect(items.map((item) => item.dataset.riskFlag)).toEqual(['accept_with_risk', 'other']);
    expect(items[1].textContent).toContain('其他风险标记 2 项');
    expect(items[1].textContent).toContain('审计记录');
    expect(article.outerHTML).not.toMatch(/x_internal_flag|another_code/);
  });

  it('riskFlags 缺失、为空或只有空白：不显示徽标与风险详情', () => {
    const variants: Array<Partial<TaskCardView>> = [{}, { riskFlags: [] }, { riskFlags: ['', '   '] }];
    for (const patch of variants) {
      const target = run({ taskCards: [card(patch)] });
      render(<TaskFlowCard run={target} card={target.taskCards[0]} />);
      const article = screen.getByRole('article', { name: '任务卡 TC-01 补齐契约回读验收' });
      expect(article.classList.contains('has-risk')).toBe(false);
      expect(article.hasAttribute('data-risk-pass')).toBe(false);
      expect(within(article).queryByTestId('risk-pass-badge')).toBeNull();
      expect(within(article).queryByTestId('card-risk-detail')).toBeNull();
      cleanup();
    }
  });

  it('编排汇报块的任务卡列表：只有带风险标记的任务卡显示徽标；事实条统计「带风险通过 N」', () => {
    const target = run({
      state: 'completed',
      endedAt: T0 + 9_000,
      taskCards: [card({ id: 'card-2', cardKey: 'TC-02', seq: 2, title: '补充接口文档' }), card({ riskFlags: ['review_risk_accepted'] })],
    });
    seedRuns(target);
    render(<TurnList turns={[turnFor(target, [], { replyText: '## 中控汇报\n\n两张任务卡均已交付。' })]} project={PROJECT} />);

    const list = document.querySelector<HTMLElement>('.task-flow-list');
    if (!list) throw new Error('任务卡列表未渲染');
    expect(list.getAttribute('aria-label')).toBe('任务卡流转');
    const cards = [...list.querySelectorAll<HTMLElement>('.task-flow-card')];
    expect(cards.map((el) => el.dataset.cardKey)).toEqual(['TC-01', 'TC-02']);
    expect(cards.map((el) => el.dataset.riskPass ?? null)).toEqual(['true', null]);
    expect(within(list).getAllByTestId('risk-pass-badge')).toHaveLength(1);
    expect(within(cards[0]).getByTestId('risk-pass-badge').textContent).toContain(RISK_PASS_LABEL);
    expect(within(cards[0]).getByTestId('card-risk-detail').textContent).toContain('评审轮次用尽后带风险放行');
    expect(within(cards[1]).queryByTestId('risk-pass-badge')).toBeNull();
    expect(within(cards[1]).queryByTestId('card-risk-detail')).toBeNull();
    expect(within(screen.getByTestId('fact-strip')).getByText('2 张 · 已通过 2 · 带风险通过 1')).toBeTruthy();
  });

  it('越界产出经逐项确认强制合入：回执逐项标注「强制越界合入」，风险详情以自然中文说明且不暴露内部编码', async () => {
    const outputs: TaskCardView['outputs'] = [
      { relPath: 'docs/guide.md', changeKind: 'modified', inScope: true, sha256: 'a'.repeat(64), attempt: 1, bytes: 10 },
      { relPath: 'scripts/sync.sh', changeKind: 'added', inScope: false, sha256: 'b'.repeat(64), attempt: 1, bytes: 4 },
    ];
    const target = run({ taskCards: [card({ outputs, riskFlags: ['out_of_scope_forced'] })] });
    const gate = { reason: 'out_of_scope_merge', digest: 'c'.repeat(64) };
    fake.ipc.projectWorktreeList.mockResolvedValue([]);
    fake.ipc.sandboxMergePreview.mockResolvedValue({
      outputsDigest: 'd'.repeat(64), targetHead: 'NON_GIT', targetState: 'e'.repeat(64), files: outputs,
      outOfScopePaths: ['scripts/sync.sh'], nonOverridablePaths: [], alreadyApplied: null, confirm: gate,
    });
    fake.ipc.sandboxMergeOutputs.mockResolvedValue({
      mergedFiles: ['docs/guide.md', 'scripts/sync.sh'], targetPath: PROJECT.rootPath, commitSha: null,
      mergeId: '0193a5b2-7c41-7d10-9e2f-4a6b8c0d1e2f', replayed: false, forcedOutOfScope: ['scripts/sync.sh'],
    });
    render(<TaskFlowCard run={target} card={target.taskCards[0]} />);
    const article = screen.getByRole('article', { name: /带风险通过/ });
    expect(within(article).getByTestId('card-risk-detail').textContent).toContain('越界产出经确认合入');

    fireEvent.click(screen.getByRole('button', { name: '审阅并合入到项目…' }));
    const dialog = await screen.findByRole('alertdialog', { name: /合入沙箱产出/ });
    const confirm = within(dialog).getByRole('button', { name: '确认合入沙箱产出' }) as HTMLButtonElement;
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'scripts/sync.sh' }));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: T3_ACKNOWLEDGE }));
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole('textbox', { name: `输入「${FORCE_MERGE_PHRASE}」以解锁提交` }), {
      target: { value: FORCE_MERGE_PHRASE },
    });
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);

    const receipt = await screen.findByTestId('merge-receipt');
    expect(fake.ipc.sandboxMergeOutputs).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ confirm: gate, approvedOutOfScopePaths: ['scripts/sync.sh'], allowRemerge: false }),
    );
    expect(within(receipt).getByTestId('merge-receipt-forced').textContent).toBe(`${MERGE_RECEIPT_TEXT.forced} 1`);
    const forced = [...receipt.querySelectorAll<HTMLElement>('li[data-forced="true"]')];
    expect(forced.map((li) => li.textContent)).toEqual([`scripts/sync.sh${MERGE_RECEIPT_TEXT.forced}`]);
    expect(within(receipt).queryByTestId('merge-receipt-replayed')).toBeNull();
    expect(article.textContent).not.toMatch(/out_of_scope_forced/);
  });
});

/* ───────────────────────── 源码约束 ───────────────────────── */

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

/** node 内置模块以非字面量说明符动态导入（与画布单测一致）。 */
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

describe('验证、收割与席位决策', () => {
  it('详情导入失败只影响当前卡；纯选项卡仍能提交，重试会重新导入详情', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      fake.beforeChunkImport.mockRejectedValueOnce(new Error('Temporary chunk load failure'));
      const broken = modernRun(newDecision('verify_failed', { excerpt: verifierLog('safe output') }, [option('stop', 'Stop')]));
      const pure = { ...modernRun(decision({ id: 'pure-option', options: [option('replan', 'Replan')] })), id: 'pure-run' };
      fake.ipc.orchDecide.mockResolvedValueOnce(resolvedRun(pure, 'replan'));
      render(<main>
        <DecisionCard run={broken} decision={broken.decisions[0]} />
        <DecisionCard run={pure} decision={pure.decisions[0]} />
      </main>);
      const fallback = await screen.findByRole('alert');
      expect(fallback.getAttribute('data-crash-region')).toBe('决策详情');
      fireEvent.click(modernChoice(decisionCardEl(), 'replan'));
      await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runId: pure.id })));
      fireEvent.click(within(fallback).getByRole('button', { name: '重试渲染' }));
      expect((await screen.findByTestId('verify-output')).textContent).toBe('safe output');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(fake.beforeChunkImport).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
    }
  });

  it('用纯文本显示失败日志并按 UTF-8 裁剪；接受前明确提示产出未验证', async () => {
    const current = modernRun(newDecision('verify_failed', {
      checkId: 'unit-tests', exitCode: 7, roundsUsed: 2, selfHealMax: 0,
      excerpt: verifierLog('<img src="https://example.invalid/pixel">\n' + '界🧪'.repeat(5000)),
      log: 'private material must not appear',
    }, [
      option('authorize_extra_heal', 'Authorize another heal'),
      option('accept_unverified', 'Accept unverified'),
      option('skip_verify', 'Skip'),
      option('replan', 'Replan', false, false, 'Replan limit reached'),
      option('stop', 'Stop'),
    ]));
    fake.ipc.orchDecide.mockResolvedValueOnce(resolvedRun(current, 'accept_unverified'));
    const el = await renderModern(current);
    expect(el.textContent).toContain('unit-tests');
    expect(el.textContent).toContain('退出码7');
    expect(el.textContent).toContain('已用修复轮数2');
    expect(el.textContent).toContain('自动修复未设轮次上限');
    expect(el.textContent).toContain('不可信验证输出，已脱敏裁剪');
    const output = within(el).getByTestId('verify-output');
    expect(output.textContent).toContain('<img src=');
    expect(output.querySelector('img')).toBeNull();
    expect(new TextEncoder().encode(output.textContent ?? '').length).toBeLessThanOrEqual(16 * 1024);
    expect(output.textContent).not.toContain('\ufffd');
    expect(el.textContent).toContain('日志或受影响的文件过长，已省略部分内容。');
    expect(within(el).queryByTestId('verify-withheld')).toBeNull();
    expect(el.textContent).not.toContain('private material must not appear');
    expect(optionButtons(el).map((button) => button.dataset.choice)).toEqual(current.decisions[0].options.map(({ choice }) => choice));
    const replan = modernChoice(el, 'replan');
    expect(replan.disabled).toBe(true);
    expect(describedBy(replan).textContent).toContain('每次编排最多重新规划 1 次');
    fireEvent.click(modernChoice(el, 'accept_unverified'));
    const gate = within(el).getByRole('alertdialog');
    expect(gate.textContent).toContain('接受后将标记为未验证');
    expect(fake.ipc.orchDecide).not.toHaveBeenCalled();
    fireEvent.click(within(gate).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledWith(expect.objectContaining({ choice: 'accept_unverified' })));
  });

  it('展示命令清单与配置指纹，以原请求重发服务端信任摘要', async () => {
    const sha256 = 'a'.repeat(64);
    const confirm = { reason: 'verify_trust', digest: 'b'.repeat(64) };
    const current = modernRun(newDecision('verify_untrusted', {
      sha256, commands: [{ id: 'unit', argv: ['npm', 'test', '--', 'with spaces'], cwd: 'web', timeoutMs: 4000 }],
    }, [
      option('trust_and_run', 'Trust and run'), option('skip_verify', 'Skip', false, false, '验证策略不允许跳过'), option('stop', 'Stop'),
    ]));
    fake.ipc.orchDecide.mockRejectedValueOnce({
      code: 'CONFIRMATION_REQUIRED', message: 'Confirm', retryable: false, detail: { confirm, tier: 't2', summary: 'Review configuration' },
    }).mockResolvedValueOnce(resolvedRun(current, 'trust_and_run'));
    const el = await renderModern(current);
    expect(el.textContent).toContain('.kordox/verify.toml SHA-256');
    expect(el.textContent).toContain(sha256);
    expect(el.textContent).toContain('["npm","test","--","with spaces"]');
    expect(el.textContent).toContain('目录：web');
    expect(el.textContent).toContain('尚未启用操作系统级网络隔离');
    const skip = modernChoice(el, 'skip_verify');
    expect(skip.disabled).toBe(true);
    expect(describedBy(skip).textContent).toContain('验证策略不允许跳过');
    fireEvent.click(modernChoice(el, 'trust_and_run'));
    fireEvent.click(within(el).getByRole('button', { name: '确认提交' }));
    const digest = await within(el).findByTestId('confirm-gate-digest');
    expect(digest.getAttribute('title')).toBe(confirm.digest);
    fireEvent.click(within(el).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(2));
    const [[original], [retried]] = fake.ipc.orchDecide.mock.calls;
    expect(retried).toEqual({ ...original, options: { confirm } });
  });

  it.each([
    'token=private-marker',
    JSON.stringify('private-marker'),
    '{"excerpt":"private-marker"',
    JSON.stringify({ checkId: 'unit', exitCode: 7, log: 'private-marker' }),
    JSON.stringify({ clippedLog: 'private-marker', logExcerpt: 'private-marker' }),
  ])('不显示无法确认脱敏的验证输出：%s', async (context) => {
    const el = await renderModern(modernRun(decision({ kind: 'verify_failed', context, options: [option('stop', 'Stop')] })));
    expect(el.textContent).toContain('不可信验证输出');
    expect(el.textContent).toContain('仅显示上方安全摘要');
    expect(el.textContent).not.toContain('private-marker');
    expect(within(el).queryByTestId('verify-output')).toBeNull();
    expect(within(el).getByTestId('verify-withheld').textContent).toContain('格式异常或未确认脱敏');
  });

  it('发现项按检查分组；完整性红线不可勾选且永久阻止接受', async () => {
    const el = await renderModern(modernRun(newDecision('harvest_findings', { findings: [
      { class: 'risk', checkId: 'write_scope', path: 'docs/outside.txt' },
      { class: 'integrity', checkId: 'git_integrity', path: 'repo-config' },
    ] }, [option('accept_findings', 'Accept'), option('stop', 'Stop', false, false, '停止操作已被禁用')])));
    const redline = within(el).getByRole('group', { name: 'Git 完整性' });
    expect(redline.textContent).toContain('完整性红线 · 不可绕过');
    expect((within(redline).getByRole('checkbox') as HTMLInputElement).disabled).toBe(true);
    const risk = within(el).getByRole('group', { name: '写入范围' });
    fireEvent.click(within(risk).getByRole('checkbox'));
    const accept = modernChoice(el, 'accept_findings');
    expect(accept.disabled).toBe(true);
    expect(describedBy(accept).textContent).toContain('存在完整性红线');
    expect(describedBy(modernChoice(el, 'stop')).textContent).toContain('停止操作已被禁用');
    fireEvent.click(accept);
    expect(fake.ipc.orchDecide).not.toHaveBeenCalled();
  });

  it('逐项核对风险才接受；高风险服务端挑战再次勾选后才提交', async () => {
    const current = modernRun(newDecision('harvest_findings', { findings: [
      { class: 'risk', checkId: 'symlink', path: 'docs/shortcut' },
      { class: 'risk', checkId: 'symlink', path: 'docs/other-shortcut' },
    ] }, [option('accept_findings', 'Accept', true), option('stop', 'Stop')]));
    const confirm = { reason: 'harvest_findings', digest: 'c'.repeat(64) };
    fake.ipc.orchDecide.mockRejectedValueOnce({
      code: 'CONFIRMATION_REQUIRED', message: 'Confirm', retryable: false, detail: { confirm, tier: 't3' },
    }).mockResolvedValueOnce(resolvedRun(current, 'accept_findings'));
    const el = await renderModern(current);
    const accept = modernChoice(el, 'accept_findings');
    const [one, two] = within(el).getAllByRole('checkbox');
    expect(accept.disabled).toBe(true);
    fireEvent.click(one);
    expect(accept.disabled).toBe(true);
    fireEvent.click(two);
    expect(accept.disabled).toBe(false);
    fireEvent.click(accept);
    // Withdrawing an acknowledgement invalidates even an already-open local confirmation.
    fireEvent.click(one);
    expect((within(el).getByRole('button', { name: '确认提交' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(one);
    fireEvent.click(within(el).getByRole('button', { name: '确认提交' }));
    await within(el).findByTestId('confirm-gate-digest');
    const gate = within(el).getByRole('alertdialog');
    const submit = within(gate).getByRole('button', { name: '确认提交' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect((one as HTMLInputElement).closest('fieldset')?.disabled).toBe(true);
    fireEvent.click(within(gate).getByRole('checkbox', { name: T3_ACKNOWLEDGE }));
    fireEvent.click(submit);
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(2));
    expect(fake.ipc.orchDecide.mock.calls[1][0].options.confirm).toEqual(confirm);
  });

  it.each([
    { checkId: 'write_scope', path: 'tmp/outside' },
    { class: 'unknown', checkId: 'write_scope', path: 'tmp/outside' },
    { class: 'risk', checkId: 'unknown_check', summary: '来自未知检查的结果' },
    { class: 'risk', checkId: 'write_scope' },
    { class: 'risk', checkId: 'path_integrity', path: ' ', detail_json: '{}' },
    { class: 'risk', checkId: 'secret', message: 'never show raw credential' },
  ])('遇到无法核对的发现项时不放行：%j', async (finding) => {
    const incompleteFindings = modernRun(newDecision('harvest_findings', { findings: [
      { class: 'risk', checkId: 'write_scope', path: 'docs/outside.txt' }, finding,
    ] }, [option('accept_findings', 'Accept')]));
    const el = await renderModern(incompleteFindings);
    fireEvent.click(within(el).getByRole('checkbox'));
    const accept = modernChoice(el, 'accept_findings');
    expect(accept.disabled).toBe(true);
    expect(describedBy(accept).textContent).toContain('发现项清单不完整');
    expect(el.textContent).not.toContain('never show raw credential');
    expect(fake.ipc.orchDecide).not.toHaveBeenCalled();
  });

  it.each(['rev', 'context'] as const)('收割卡 %s 更新后清除确认和勾选，批注仍保留', async (change) => {
    const first = newDecision('harvest_findings', { findings: [{ class: 'risk', checkId: 'write_scope', path: 'docs/first' }] },
      [option('accept_findings', 'Accept')]);
    const current = modernRun(first);
    const next = change === 'rev' ? { ...first, rev: first.rev + 1 } :
      { ...first, context: JSON.stringify({ findings: [{ class: 'risk', check_id: 'ci_lockfile', detail_json: '{"summary":"更新锁文件"}' }] }) };
    const el = await renderModern(current);
    fireEvent.change(within(el).getByRole('textbox', { name: /批注/ }), { target: { value: '  请保留我的核对说明  ' } });
    fireEvent.click(within(el).getByRole('checkbox'));
    fireEvent.click(modernChoice(el, 'accept_findings'));
    expect(within(el).getByRole('alertdialog')).toBeTruthy();
    await act(async () => seedRuns({ ...current, rev: current.rev + 1, decisions: [next] }));
    const refreshed = decisionCardEl();
    expect(within(refreshed).queryByRole('alertdialog')).toBeNull();
    expect((within(refreshed).getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    expect(modernChoice(refreshed, 'accept_findings').disabled).toBe(true);
    expect((within(refreshed).getByRole('textbox', { name: /批注/ }) as HTMLTextAreaElement).value).toBe('  请保留我的核对说明  ');
  });

  it('版本过期触发真实快照刷新后，详情卡仍显示原批注', async () => {
    const first = newDecision('verify_failed', { excerpt: 'check failed' }, [option('skip_verify', 'Skip')]);
    const current = modernRun(first);
    fake.ipc.orchDecide.mockRejectedValueOnce({ code: 'DECISION_STALE', message: 'Decision changed', retryable: false });
    fake.ipc.orchGet.mockResolvedValueOnce({ ...current, rev: current.rev + 1, decisions: [{ ...first, rev: first.rev + 1 }] });
    const el = await renderModern(current);
    fireEvent.change(within(el).getByRole('textbox', { name: /批注/ }), { target: { value: '保留这段批注' } });
    fireEvent.click(modernChoice(el, 'skip_verify'));
    await screen.findByTestId('decision-stale');
    expect(fake.ipc.orchGet).toHaveBeenCalledTimes(1);
    expect((screen.getByRole('textbox', { name: /批注/ }) as HTMLTextAreaElement).value).toBe('保留这段批注');
  });

  it('验证命令清单不完整时不允许确认信任', async () => {
    const incompleteVerify = modernRun(newDecision('verify_untrusted', { sha256: 'a'.repeat(64), commands: [{ argv: [] }] },
      [option('trust_and_run', 'Trust and run')]));
    const el = await renderModern(incompleteVerify);
    expect(modernChoice(el, 'trust_and_run').disabled).toBe(true);
  });

  it('说明席位命中规则与未实测能力，展示其他待处理数量并允许更换席位', async () => {
    const seat = newDecision('seat_confirm', seatChallenge(), [
      option('confirm_seat', 'Confirm seat', false, false, '目标席位暂不可用'),
      option('switch_seat', 'Switch seat'), option('stop', 'Stop'),
    ]);
    const current = {
      ...modernRun(seat), queuedDecisionCount: 2,
      decisions: [seat, { ...seat, id: 'already-settled', state: 'resolved' as const }],
    };
    fake.ipc.orchDecide.mockResolvedValueOnce(resolvedRun(current, 'switch_seat'));
    const el = await renderModern(current);
    expect(el.textContent).toContain('设备 mac-mini · 可执行文件 codex → 需确认（远端设备需人工确认）');
    expect(el.textContent).toContain('mac-mini');
    expect(el.textContent).toContain('codex · gpt-5-codex');
    expect(el.textContent).toContain('模型能力尚未实测');
    expect(el.textContent).toContain('自动挑选下一个可用席位');
    expect(el.textContent).not.toContain('rule-remote-codex');
    expect(within(el).getByRole('status').textContent).toBe('还有 2 项待处理');
    const confirmSeat = modernChoice(el, 'confirm_seat');
    expect(confirmSeat.disabled).toBe(true);
    expect(describedBy(confirmSeat).textContent).toContain('目标席位暂不可用');
    fireEvent.click(modernChoice(el, 'switch_seat'));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledWith(expect.objectContaining({ choice: 'switch_seat' })));
  });

  it.each([
    ['放置规则缺失', seatChallenge({ rule: null }), '命中规则'],
    ['放置规则形状不符', seatChallenge({ rule: { id: 'rule-x', enabled: true, selector: {}, effect: 'confirm', origin: 'user' } }), '命中规则'],
    ['设备缺失', seatChallenge({}, { deviceId: '' }), '目标设备'],
    ['工具未知', seatChallenge({}, { executableId: '未知' }), '执行席位'],
  ])('席位挑战%s时只禁用确认', async (_case, challenge, label) => {
    const el = await renderModern(modernRun(newDecision('seat_confirm', challenge,
      [option('confirm_seat', 'Confirm seat'), option('switch_seat', 'Switch seat'), option('stop', 'Stop')])));
    const confirm = modernChoice(el, 'confirm_seat');
    expect(confirm.disabled).toBe(true);
    expect(describedBy(confirm).textContent).toContain(`无法识别${label}`);
    expect(modernChoice(el, 'switch_seat').disabled).toBe(false);
    expect(modernChoice(el, 'stop').disabled).toBe(false);
  });

  it('未实测席位挑战不带放置规则（rule 为 null）时不要求命中规则，确认可用', async () => {
    const el = await renderModern(modernRun(newDecision('seat_confirm', seatChallenge({ rule: null, reason: 'unverified_seat' }),
      [option('confirm_seat', 'Confirm seat'), option('switch_seat', 'Switch seat'), option('stop', 'Stop')])));
    expect(modernChoice(el, 'confirm_seat').disabled).toBe(false);
    expect(el.textContent).not.toContain('命中规则');
    expect(el.textContent).toContain('模型能力尚未实测');
  });
});

/* ───────────────────────── 验证中（verifying） ───────────────────────── */

describe('验证中 · 任务卡执行状态', () => {
  it('orchMeta：中文标签、统计顺序在「评审中」与「执行中」之间、运行语气、仍在流转，并计入事实条', () => {
    expect(EXEC_STATE_LABEL.verifying).toBe('验证中');
    const at = EXEC_STATE_ORDER.indexOf('verifying');
    expect(at).toBeGreaterThan(0);
    expect(EXEC_STATE_ORDER.slice(at - 1, at + 2)).toEqual(['reviewing', 'verifying', 'running']);
    expect(execStateTone('verifying')).toBe('run');
    expect(isActiveExecState('verifying')).toBe(true);
    expect(cardTallyText([
      card({ execState: 'running' }),
      card({ id: 'card-2', cardKey: 'TC-02', execState: 'verifying' }),
      card({ id: 'card-3', cardKey: 'TC-03', execState: 'reviewing' }),
      card({ id: 'card-4', cardKey: 'TC-04', execState: 'verifying' }),
    ])).toBe('4 张 · 评审中 1 · 验证中 2 · 执行中 1');
    expect(cardTallyText([card({ execState: 'verifying' })])).toBe('1 张 · 验证中 1');
  });

  it('TaskFlowCard：徽标显示「验证中」（运行语气），阶段 ④ 仍是当前步骤而非已完成', () => {
    const target = run({ state: 'execution', taskCards: [card({ execState: 'verifying', verifyRound: 1 })] });
    render(<TaskFlowCard run={target} card={target.taskCards[0]} />);
    const article = screen.getByRole('article', { name: '任务卡 TC-01 补齐契约回读验收' });
    expect(article.classList.contains('exec-verifying')).toBe(true);
    const badge = within(article).getByTestId('card-exec-state');
    expect(badge.textContent).toBe('验证中');
    expect(badge.className).toBe('pill-badge run');
    const stages = within(article).getByRole('list', { name: '任务卡 4 阶段流转' });
    const dispatch = stages.querySelector<HTMLElement>('[data-stage="3"]');
    expect(dispatch?.getAttribute('aria-current')).toBe('step');
    expect(dispatch?.classList.contains('is-current')).toBe(true);
    expect(dispatch?.querySelector('.tf-stage-detail')?.textContent).toBe('验证中');
    expect(stages.querySelectorAll('[aria-current="step"]')).toHaveLength(1);
    expect(article.textContent).not.toMatch(/verifying/i);
    cleanup();

    // 对照：验证通过到达终态后，阶段 ④ 标记为已完成，不再是当前步骤
    const passed = run({ state: 'execution', taskCards: [card({ execState: 'passed' })] });
    render(<TaskFlowCard run={passed} card={passed.taskCards[0]} />);
    const done = screen.getByRole('list', { name: '任务卡 4 阶段流转' }).querySelector<HTMLElement>('[data-stage="3"]');
    expect(done?.hasAttribute('aria-current')).toBe(false);
    expect(done?.classList.contains('is-done')).toBe(true);
  });
});

/* ───────────────────────── 验证 / 收割 / 席位决策 · 后端真实载荷 ───────────────────────── */

/** 按 verification/log.rs 的信封格式封装（正文转义 & < >、每行以换行结尾；`truncated` 时首行写截断标记）。 */
function verifierEnvelope(lines: readonly string[], truncated = false): string {
  const escape = (line: string) => line.replace(/[&<>]/g, (char) => (char === '&' ? '&amp;' : char === '<' ? '&lt;' : '&gt;'));
  const marker = truncated ? '[Log or affected files truncated]\n' : '';
  return `<verifier-log untrusted="true">\n${marker}${lines.map((line) => `${escape(line)}\n`).join('')}</verifier-log>`;
}

interface VerifyFailedPayload {
  check: string;
  argv: readonly string[];
  exit: number | null;
  prior: string;
  healTokens: number | null;
  log: string;
}

/** orchestrator/dag_runtime.rs 自动修复轮次用尽后下发的 verify_failed 纯文本 context。 */
function verifyFailedContext({ check, argv, exit, prior, healTokens, log }: VerifyFailedPayload): string {
  return [
    '验证失败，已用完自动修复轮次。',
    `Check ${check}, argv ${JSON.stringify(argv)}, exit ${exit === null ? 'None' : `Some(${exit})`}.`,
    `Previous repair summary (untrusted JSON string): ${JSON.stringify(prior)}`,
    ...(healTokens === null
      ? []
      : [`Unlimited heal mode: ${healTokens} reported tokens for this card so far. Retries may incur additional provider charges.`]),
    log,
  ].join('\n');
}

/** 5 类凭证样本（拆开拼接，避免本文件自身被凭据扫描误报）。 */
const PEM_BLOCK = [
  ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' '),
  `MIIB${'Q'.repeat(40)}`,
  ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' '),
];
const urlSample = ['https://deploy', 'pa55word@example.invalid/repo.git'].join(':');
const bearerSample = ['Bearer', 'abcDEF123456ghiJKL'].join(' ');
const providerSample = ['sk', `proj${'Q'.repeat(20)}`].join('-');
const tokenSample = ['token', 'tok3n-value-123'].join('=');

const VERIFY_LOG_LINES = [
  'Affected files:',
  '- src/lib.rs',
  '- src/verify/mod.rs',
  'running 12 tests',
  '[Middle of verifier log omitted; inspect full verifier archive]',
  `curl -H ${bearerSample}`,
  `clone ${urlSample}`,
  `provider key ${providerSample}`,
  `export ${tokenSample}`,
  ...PEM_BLOCK,
  'assertion failed: left < right && ready',
  'test result: FAILED. 11 passed; 1 failed',
];

/** 界面应显示的日志：标记行换成中文，5 类凭证全部遮盖，转义实体还原为原字符（按纯文本渲染）。 */
const VERIFY_LOG_SHOWN = [
  '受影响的文件：',
  '- src/lib.rs',
  '- src/verify/mod.rs',
  'running 12 tests',
  '（中间部分已省略，请查看完整验证存档）',
  `curl -H Bearer ${MASKED}`,
  `clone https://${MASKED}@example.invalid/repo.git`,
  `provider key ${MASKED}`,
  `export token=${MASKED}`,
  '[已隐藏的私钥]',
  'assertion failed: left < right && ready',
  'test result: FAILED. 11 passed; 1 failed',
].join('\n');

const VERIFY_FAILED_CONTEXT = verifyFailedContext({
  check: 'unit-tests',
  argv: ['cargo', 'test', '--workspace'],
  exit: 101,
  prior: '上一轮修复：调整断言顺序 prior-marker',
  healTokens: 48213,
  log: verifierEnvelope(VERIFY_LOG_LINES, true),
});

const VERIFY_FAILED_OPTIONS = [
  option('authorize_extra_heal', '追加一轮修复'),
  option('accept_unverified', '接受未验证', false, true),
  option('skip_verify', '本卡跳过验证'),
  option('replan', '重新规划', false, false, '本次运行无法重新规划'),
  option('stop', '停止编排'),
];

function verifyFailedRun(): OrchestrationRunView {
  return run({
    state: 'awaiting_decision',
    resumeState: 'execution',
    taskCards: [card({ execState: 'verifying', verifyRound: 3 })],
    decisions: [decision({ kind: 'verify_failed', title: '验证失败', context: VERIFY_FAILED_CONTEXT, options: VERIFY_FAILED_OPTIONS })],
  });
}

const PROFILE_SHA = '3f'.repeat(32);
const PREVIOUS_SHA = '7c'.repeat(32);
const CHECK_UNIT = { id: 'unit', level: 'unit', run: ['cargo', 'test', '--workspace'], timeout_secs: 600, when_changed: ['src/**', 'Cargo.toml'] };
const CHECK_FMT = { id: 'fmt', level: 'fmt', run: ['cargo', 'fmt', '--check'], timeout_secs: null, when_changed: [] };
const CHECK_LINT = { id: 'lint', level: 'lint', run: ['cargo', 'clippy', '--', '-D', 'warnings'], timeout_secs: null, when_changed: [] };
const FROZEN_EXPLAIN = '此次运行使用主工作树的冻结验证配置。命令将在本机运行仓库代码，没有操作系统级隔离或断网。';
const DETECTED_EXPLAIN =
  '项目未配置验证。以下是清单探测建议，不会写入仓库。命令将在本机运行仓库代码，没有操作系统级隔离或断网。Windows 不支持 npm.cmd，可改用明确的 node.exe 与 npm-cli.js。';
const HEAL_NOTICE = 'Automatic retries have no round limit and can continue until the run budget is exhausted.';

type ProfileSpec = Readonly<Record<string, unknown>> & { defaults: { self_heal_max: number } };

/** orchestrator/dag_runtime.rs 下发的 verify_untrusted 纯文本 context：说明、`SHA-256:` 行、美化 JSON、无上限提示行。 */
function verifyUntrustedContext(explain: string, sha: string, spec: ProfileSpec): string {
  return `${explain}\nSHA-256: ${sha}\n${JSON.stringify(spec, null, 2)}\n${spec.defaults.self_heal_max === 0 ? HEAL_NOTICE : ''}`;
}

const PROFILE_SPEC = {
  checks: [CHECK_UNIT, CHECK_FMT],
  defaults: { mode: 'required', self_heal_max: 0, timeout_secs: 900, env_passthrough: ['CARGO_HOME', 'RUSTUP_TOOLCHAIN'] },
  worktree: { hydrate: 'none', allow_repo_hooks: true },
  diff: {
    previous_sha256: PREVIOUS_SHA,
    added: [CHECK_FMT],
    removed: [CHECK_LINT],
    changed: [{ before: { ...CHECK_UNIT, run: ['cargo', 'test'], timeout_secs: null }, after: CHECK_UNIT }],
    order_changed: false,
    defaults_changed: true,
    worktree_changed: true,
  },
};

const VERIFY_UNTRUSTED_OPTIONS = [option('trust_and_run', '信任并运行', false, true), option('skip_verify', '跳过验证'), option('stop', '停止编排')];

function verifyUntrustedDecision(spec: ProfileSpec, explain = FROZEN_EXPLAIN): DecisionView {
  return decision({
    kind: 'verify_untrusted',
    title: '验证配置尚未信任',
    context: verifyUntrustedContext(explain, PROFILE_SHA, spec),
    options: VERIFY_UNTRUSTED_OPTIONS,
  });
}

/** storage/repo/harvest_findings.rs `Approval::summary` 的载荷（StoredFinding 字段为驼峰）。 */
function harvestContext(findings: readonly unknown[]): string {
  return JSON.stringify({ cardWorktreeId: 'wt-card-1', harvestSha: '89ab'.repeat(10), findings, approvedOutOfScopePaths: ['scripts/deploy.sh'] });
}

const SECRET_FINGERPRINT = '0123456789abcdef'.repeat(4);
const SECRET_FINDING = {
  id: 'hf-secret',
  checkId: 'secret',
  class: 'risk',
  path: 'config/settings.toml',
  detail: { fingerprint: SECRET_FINGERPRINT, location: 'config/settings.toml:12' },
  fingerprint: SECRET_FINGERPRINT,
  resolution: 'open',
};
const SCOPE_FINDING = {
  id: 'hf-scope',
  checkId: 'write_scope',
  class: 'risk',
  path: 'scripts/deploy.sh',
  detail: {},
  fingerprint: 'fedcba9876543210'.repeat(4),
  resolution: 'open',
};
const HARVEST_OPTIONS = [option('accept_findings', '接受发现项'), option('stop', '停止编排')];
const SEAT_CONTEXT = JSON.stringify(seatChallenge());

describe('验证 / 收割 / 席位决策 · 后端真实载荷', () => {
  it('纯函数：verify_failed 纯文本按行解析；标记行换成中文，5 类凭证全部遮盖', () => {
    const failure = readVerifyFailure(VERIFY_FAILED_CONTEXT);
    expect(failure).toMatchObject({ check: 'unit-tests', argv: ['cargo', 'test', '--workspace'], exitCode: 101, roundsUsed: null, unlimitedHeal: true });
    expect(failure.log).toEqual({ trusted: true, truncated: true, text: VERIFY_LOG_SHOWN });
    const plain = readVerifyFailure(verifyFailedContext({
      check: 'lint', argv: ['cargo', 'clippy'], exit: null, prior: '', healTokens: null, log: verifierEnvelope(['clean']),
    }));
    expect(plain).toMatchObject({ check: 'lint', argv: ['cargo', 'clippy'], exitCode: null, unlimitedHeal: false });
    expect(plain.log).toEqual({ trusted: true, truncated: false, text: 'clean' });

    expect(maskCredentials(PEM_BLOCK.join('\n'))).toBe('[已隐藏的私钥]');
    expect(maskCredentials(urlSample)).toBe(`https://${MASKED}@example.invalid/repo.git`);
    expect(maskCredentials(bearerSample)).toBe(`Bearer ${MASKED}`);
    expect(maskCredentials(providerSample)).toBe(MASKED);
    expect(maskCredentials(tokenSample)).toBe(`token=${MASKED}`);
    expect(maskCredentials('test result: FAILED. 11 passed; 1 failed')).toBe('test result: FAILED. 11 passed; 1 failed');
  });

  it('verify_failed：结构化摘要 + 已脱敏日志；修复轮数回退到任务卡记录；上一轮修复摘要与英文标记行不渲染', async () => {
    const el = await renderModern(verifyFailedRun());
    expect(within(el).getByTestId('decision-title').textContent).toBe('Awaiting decision · 验证失败');
    expect(el.textContent).toContain('失败检查unit-tests');
    expect(el.textContent).toContain('验证命令["cargo","test","--workspace"]');
    expect(el.textContent).toContain('退出码101');
    expect(el.textContent).toContain('已用修复轮数3');
    expect(el.textContent).toContain('自动修复未设轮次上限');
    expect(within(el).getByTestId('verify-output').textContent).toBe(VERIFY_LOG_SHOWN);
    expect(el.textContent).toContain('不可信验证输出，已脱敏裁剪');
    expect(el.textContent).toContain('日志或受影响的文件过长，已省略部分内容。');
    expect(within(el).queryByTestId('verify-withheld')).toBeNull();
    for (const hidden of [
      '上一轮修复', 'prior-marker', 'Previous repair summary', 'Unlimited heal mode', 'Affected files:', 'Middle of verifier log',
      'truncated]', 'pa55word', 'abcDEF123456', 'tok3n-value', providerSample, 'PRIVATE KEY', 'MIIB',
    ]) {
      expect(el.textContent).not.toContain(hidden);
    }
    expect(optionButtons(el).map((button) => button.dataset.choice)).toEqual(VERIFY_FAILED_OPTIONS.map(({ choice }) => choice));
    expect(describedBy(modernChoice(el, 'replan')).textContent).toContain('本次运行无法重新规划');
  });

  it('verify_failed · 接受未验证：服务端 T2 确认挑战打开 ConfirmGate，并以同一 requestId 补交确认凭据', async () => {
    const current = verifyFailedRun();
    const summary = '确认接受未通过验证的卡片；结果将标记为未验证。';
    const confirm = { reason: 'accept_unverified', digest: 'd'.repeat(64) };
    fake.ipc.orchDecide
      .mockRejectedValueOnce({ code: 'CONFIRMATION_REQUIRED', message: summary, retryable: false, detail: { ...confirm, tier: 't2', summary } })
      .mockResolvedValueOnce(resolvedRun(current, 'accept_unverified', { execState: 'passed', riskFlags: ['unverified'] }));
    const el = await renderModern(current);
    fireEvent.click(modernChoice(el, 'accept_unverified'));
    let gate = within(el).getByRole('alertdialog');
    expect(gate.textContent).toContain('接受后将标记为未验证');
    fireEvent.click(within(gate).getByRole('button', { name: '确认提交' }));

    const digest = await within(el).findByTestId('confirm-gate-digest');
    expect(digest.getAttribute('title')).toBe(confirm.digest);
    gate = within(el).getByRole('alertdialog');
    expect(within(gate).getByTestId('confirm-gate-tier').classList.contains('tier-t2')).toBe(true);
    expect(within(gate).getByTestId('confirm-gate-reason').textContent).toContain('接受未验证产出');
    expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1);
    fireEvent.click(within(gate).getByRole('button', { name: '确认提交' }));

    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(2));
    const [[original], [retried]] = fake.ipc.orchDecide.mock.calls;
    expect(original).toEqual({ requestId: expect.any(String), runId: RUN_ID, decisionId: DECISION_ID, rev: 1, choice: 'accept_unverified' });
    expect(retried).toEqual({ ...original, options: { confirm } });
    await waitFor(() => expect(screen.getByTestId('decision-receipt').textContent).toContain('接受未验证'));
  });

  it('纯函数：verify_untrusted 的 SHA-256 行与 JSON 块（含 verify.toml 变更摘要；清单探测无摘要；首次信任；无法读取的条目）', () => {
    const profile = readVerifyProfile(verifyUntrustedContext(FROZEN_EXPLAIN, PROFILE_SHA, PROFILE_SPEC));
    expect(profile).toMatchObject({
      sha: PROFILE_SHA, explain: FROZEN_EXPLAIN, mode: 'required', selfHealMax: 0, env: ['CARGO_HOME', 'RUSTUP_TOOLCHAIN'], repoHooks: true,
    });
    expect(profile.commands).toEqual([
      { name: 'unit', level: '单元测试', argv: CHECK_UNIT.run, cwd: null, timeout: '600 秒', whenChanged: ['src/**', 'Cargo.toml'] },
      { name: 'fmt', level: '格式检查', argv: CHECK_FMT.run, cwd: null, timeout: '900 秒', whenChanged: [] },
    ]);
    expect(profile.diff).toEqual({
      previousSha: PREVIOUS_SHA,
      firstTrust: false,
      added: ['fmt'],
      removed: ['lint'],
      changed: [{ id: 'unit', fields: ['命令', '时限'] }],
      orderChanged: false,
      defaultsChanged: true,
      worktreeChanged: true,
    });

    const detected = readVerifyProfile(verifyUntrustedContext(DETECTED_EXPLAIN, PROFILE_SHA, { ...PROFILE_SPEC, diff: null }));
    expect(detected.explain).toBe(DETECTED_EXPLAIN);
    expect(detected.diff).toBeNull();

    const first = readVerifyProfile(verifyUntrustedContext(FROZEN_EXPLAIN, PROFILE_SHA, { ...PROFILE_SPEC, diff: {
      previous_sha256: null, added: [CHECK_UNIT, CHECK_FMT], removed: [], changed: [], order_changed: false, defaults_changed: false, worktree_changed: false,
    } }));
    expect(first.diff).toMatchObject({ previousSha: null, firstTrust: true, added: ['unit', 'fmt'], removed: [], changed: [] });

    const odd = readVerifyProfile(verifyUntrustedContext(FROZEN_EXPLAIN, PROFILE_SHA, { ...PROFILE_SPEC, diff: {
      previous_sha256: 'not-a-sha', added: [{}], removed: [], changed: [{ after: CHECK_UNIT }], order_changed: true, defaults_changed: false, worktree_changed: false,
    } }));
    expect(odd.diff).toEqual({
      previousSha: null,
      firstTrust: false,
      added: [null],
      removed: [],
      changed: [{ id: 'unit', fields: [] }],
      orderChanged: true,
      defaultsChanged: false,
      worktreeChanged: false,
    });
  });

  it('verify_untrusted：说明、配置指纹、检查清单（级别 / 时限 / 触发路径）、仓库钩子、透传环境变量与 verify.toml 变更摘要', async () => {
    const el = await renderModern(modernRun(verifyUntrustedDecision(PROFILE_SPEC)));
    expect(within(el).getByTestId('decision-title').textContent).toBe('Awaiting decision · 验证配置尚未信任');
    expect(el.textContent).toContain(`.kordox/verify.toml SHA-256${PROFILE_SHA}`);
    expect(el.textContent).toContain('验证模式必须通过');
    expect(el.textContent).toContain('自动修复上限不设上限');
    expect(el.textContent).toContain(FROZEN_EXPLAIN);
    expect(el.textContent).toContain('自动修复未设轮次上限');
    expect(el.textContent).toContain('该验证配置允许运行仓库自带的钩子脚本。');
    expect(el.textContent).toContain('透传的环境变量：CARGO_HOME、RUSTUP_TOOLCHAIN');

    const commands = within(within(el).getByRole('list', { name: '待信任的验证命令' })).getAllByRole('listitem');
    expect(commands).toHaveLength(2);
    expect(commands[0].querySelector('strong')?.textContent).toBe('unit ');
    expect(commands[0].querySelector('.dd-finding-detail')?.textContent).toBe('单元测试');
    expect(commands[0].querySelector('code')?.textContent).toBe('["cargo","test","--workspace"]');
    expect(commands[0].querySelector('p')?.textContent).toBe('时限：600 秒 · 仅在这些路径变更时运行：src/**、Cargo.toml');
    expect(commands[1].querySelector('.dd-finding-detail')?.textContent).toBe('格式检查');
    expect(commands[1].querySelector('p')?.textContent).toBe('时限：900 秒');

    const diff = within(el).getByRole('region', { name: '与上次信任的验证配置相比' });
    expect(diff).toBe(within(el).getByTestId('verify-diff'));
    expect(diff.querySelector('p')?.textContent).toBe(`与上次信任的验证配置相比（上次 SHA-256：${PREVIOUS_SHA}）：`);
    expect([...diff.querySelectorAll('li')].map((item) => item.textContent)).toEqual([
      '新增检查：fmt',
      '移除检查：lint',
      '修改检查：unit（命令、时限有变化）',
      '默认设置已变更（验证模式、自动修复上限、默认时限或透传的环境变量）',
      '工作树策略已变更（依赖准备方式或是否允许运行仓库钩子）',
    ]);
    expect(el.textContent).not.toContain(HEAL_NOTICE);
    expect(el.textContent).not.toMatch(/previous_sha256|defaults_changed|worktree_changed|order_changed|allow_repo_hooks|env_passthrough|when_changed|self_heal_max|timeout_secs/);
    expect(modernChoice(el, 'trust_and_run').disabled).toBe(false);
  });

  it.each([
    {
      label: '首次信任',
      diff: { previous_sha256: null, added: [CHECK_UNIT, CHECK_FMT], removed: [], changed: [], order_changed: false, defaults_changed: false, worktree_changed: false },
      lead: '此前没有已信任的验证配置，所列检查均为首次信任：',
      items: ['新增检查：unit、fmt'],
    },
    {
      label: '无变化',
      diff: { previous_sha256: PREVIOUS_SHA, added: [], removed: [], changed: [], order_changed: false, defaults_changed: false, worktree_changed: false },
      lead: `与上次信任的验证配置相比（上次 SHA-256：${PREVIOUS_SHA}）：`,
      items: ['检查清单与设置均未变化'],
    },
    {
      label: '指纹无法读取且仅调整顺序',
      diff: { previous_sha256: 'unknown', added: [], removed: [{ id: '' }], changed: [], order_changed: true, defaults_changed: false, worktree_changed: false },
      lead: '无法读取上次信任的配置指纹，以下变更摘要仅供参考：',
      items: ['移除检查：无法读取的检查项', '检查的执行顺序已调整'],
    },
  ])('verify.toml 变更摘要 · $label', async ({ diff, lead, items }) => {
    const el = await renderModern(modernRun(verifyUntrustedDecision({ ...PROFILE_SPEC, diff })));
    const region = within(el).getByTestId('verify-diff');
    expect(region.querySelector('p')?.textContent).toBe(lead);
    expect([...region.querySelectorAll('li')].map((item) => item.textContent)).toEqual(items);
  });

  it('清单探测建议（未配置验证）没有变更摘要；后端的区分度标题原样保留', async () => {
    const el = await renderModern(modernRun({
      ...verifyUntrustedDecision({ ...PROFILE_SPEC, diff: null }, DETECTED_EXPLAIN),
      title: '未配置验证',
      options: [option('trust_and_run', '采纳并运行', false, true), option('skip_verify', '跳过验证'), option('stop', '停止编排')],
    }));
    expect(within(el).getByTestId('decision-title').textContent).toBe('Awaiting decision · 未配置验证');
    expect(el.textContent).toContain(DETECTED_EXPLAIN);
    expect(within(el).queryByTestId('verify-diff')).toBeNull();
  });

  it('harvest_findings：合法凭据项只展示位置与指纹，越界写入附加提醒；逐项勾选全部风险后才可接受', async () => {
    const current = modernRun(decision({
      kind: 'harvest_findings', title: '收割发现项待确认', context: harvestContext([SECRET_FINDING, SCOPE_FINDING]), options: HARVEST_OPTIONS,
    }));
    fake.ipc.orchDecide.mockResolvedValueOnce(resolvedRun(current, 'accept_findings'));
    const el = await renderModern(current);
    const secret = within(el).getByRole('group', { name: '凭据与敏感信息' });
    expect(secret.querySelector('code')?.textContent).toBe('config/settings.toml:12');
    expect(secret.textContent).toContain(`指纹：${SECRET_FINGERPRINT}`);
    const scope = within(el).getByRole('group', { name: '写入范围' });
    expect(scope.querySelector('code')?.textContent).toBe('scripts/deploy.sh');
    expect(el.textContent).toContain('其中 1 项超出任务写入范围，接受时需要再次逐项确认。');
    expect(within(el).queryByTestId('finding-unverifiable')).toBeNull();

    expect(el.textContent).toContain('已核对 0/2 项风险');
    const accept = modernChoice(el, 'accept_findings');
    expect(accept.disabled).toBe(true);
    expect(describedBy(accept).textContent).toContain('请先逐项核对全部风险。');
    fireEvent.click(within(secret).getByRole('checkbox'));
    expect(el.textContent).toContain('已核对 1/2 项风险');
    expect(accept.disabled).toBe(true);
    fireEvent.click(within(scope).getByRole('checkbox'));
    expect(el.textContent).toContain('已核对 2/2 项风险');
    expect(accept.disabled).toBe(false);

    fireEvent.click(accept);
    const gate = within(el).getByRole('alertdialog');
    expect(gate.textContent).toContain('已核对的风险项将按当前内容进入后续合入流程');
    fireEvent.click(within(gate).getByRole('button', { name: '确认提交' }));
    await waitFor(() =>
      expect(fake.ipc.orchDecide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ decisionId: DECISION_ID, choice: 'accept_findings' })),
    );
  });

  it.each([
    {
      kind: 'verify_untrusted' as const,
      choice: 'trust_and_run' as const,
      context: verifyUntrustedContext(FROZEN_EXPLAIN, PROFILE_SHA, PROFILE_SPEC),
      options: VERIFY_UNTRUSTED_OPTIONS,
      check: false,
      message: '只有桌面端用户可以信任验证命令，且只接受仓库或自动探测得到的验证配置。',
    },
    {
      kind: 'verify_failed' as const,
      choice: 'accept_unverified' as const,
      context: VERIFY_FAILED_CONTEXT,
      options: VERIFY_FAILED_OPTIONS,
      check: false,
      message: '当前安全策略不允许接受未验证的产出。',
    },
    {
      kind: 'harvest_findings' as const,
      choice: 'accept_findings' as const,
      context: harvestContext([SCOPE_FINDING]),
      options: HARVEST_OPTIONS,
      check: true,
      message: '存在完整性红线或发现项已变化，服务端拒绝接受；请按最新状态重新核对。',
    },
    {
      kind: 'seat_confirm' as const,
      choice: 'confirm_seat' as const,
      context: SEAT_CONTEXT,
      options: [option('confirm_seat', '确认使用该席位'), option('switch_seat', '改用其他席位'), option('stop', '停止编排')],
      check: false,
      message: '当前安全策略不允许确认该席位。',
    },
  ])('$kind · $choice：服务端红线拒绝（GUARD_FORBIDDEN）不自动重发，并给出自然中文原因', async ({ kind, choice, context, options, check, message }) => {
    fake.ipc.orchDecide.mockRejectedValueOnce({ code: 'GUARD_FORBIDDEN', message: 'Verify trust requires matching desktop user approval', retryable: false });
    const el = await renderModern(modernRun(decision({ kind, context, options })));
    if (check) for (const box of within(el).getAllByRole('checkbox')) fireEvent.click(box);
    fireEvent.click(modernChoice(el, choice));
    fireEvent.click(within(within(el).getByRole('alertdialog')).getByRole('button', { name: '确认提交' }));

    await waitFor(() => expect(useToastStore.getState().toasts[0]?.code).toBe('GUARD_FORBIDDEN'));
    expect(useToastStore.getState().toasts[0]).toMatchObject({ tone: 'error', title: '该选择被服务端安全守卫拒绝', message });
    await waitFor(() => expect(modernChoice(el, choice).disabled).toBe(false));
    expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1);
    expect(fake.ipc.orchDecide.mock.calls[0][0]).not.toHaveProperty('options');
    expect(fake.ipc.orchGet).not.toHaveBeenCalled();
    expect(within(el).queryByRole('alertdialog')).toBeNull();
    expect(within(el).queryByTestId('decision-stale')).toBeNull();
    expect(el.textContent).not.toContain('desktop user approval');
  });
});

/* ───────────────────────── 详情卡标题 ───────────────────────── */

describe('验证 / 收割 / 席位决策卡标题', () => {
  it.each([
    { kind: 'verify_untrusted' as const, title: '未配置验证', headline: 'Awaiting decision · 未配置验证' },
    { kind: 'verify_untrusted' as const, title: '验证配置尚未信任', headline: 'Awaiting decision · 验证配置尚未信任' },
    { kind: 'harvest_findings' as const, title: '接口实现节点的收割发现项', headline: 'Awaiting decision · 接口实现节点的收割发现项' },
    { kind: 'verify_failed' as const, title: 'Verification failed', headline: 'Awaiting decision · 验证失败' },
    { kind: 'seat_confirm' as const, title: '', headline: 'Awaiting decision · 席位确认' },
    { kind: 'harvest_findings' as const, title: '   ', headline: 'Awaiting decision · 收割发现项' },
  ])('$kind「$title」→「$headline」：中文标题原样保留，空标题或英文标题回退为类别名', async ({ kind, title, headline }) => {
    const el = await renderModern(modernRun(decision({ kind, title, context: '{}', options: [option('stop', '停止编排')] })));
    expect(within(el).getByTestId('decision-title').textContent).toBe(headline);
    expect(el.querySelector('.dc-kind')?.textContent).toBe(DECISION_KIND_LABEL[kind]);
  });
});

/* ───────────────────────── 排队决策 ───────────────────────── */

/** 渲染 store 中该运行的全部决策卡（与对话中逐条渲染决策卡一致）。 */
function QueueHarness() {
  const current = useOrchestrationStore((state) => state.runs[RUN_ID]);
  if (!current) return null;
  return (
    <>
      {current.decisions.map((item) => (
        <DecisionCard
          key={item.id}
          run={current}
          decision={item}
          card={current.taskCards.find((entry) => entry.id === item.taskCardId) ?? null}
        />
      ))}
    </>
  );
}

function decisionCardById(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.decision-card[data-decision-id="${id}"]`);
  if (!el) throw new Error(`决策卡 ${id} 未渲染`);
  return el;
}

async function activeDecisionCard(id: string): Promise<HTMLElement> {
  await waitFor(() => within(decisionCardById(id)).getByRole('group', { name: '决策选项' }));
  return decisionCardById(id);
}

/** 模拟后端 `orch:run` 推送：与 eventBridge 一样把快照交给编排 store（rev 单调递增才会被接受）。 */
async function pushOrchRun(next: OrchestrationRunView): Promise<void> {
  await act(async () => {
    expect(useOrchestrationStore.getState().applyRunEvent(next)).toBe(true);
  });
}

describe('排队决策 · queuedDecisionCount 生命周期', () => {
  const QUEUE_OPTIONS = [option('skip_verify', '本卡跳过验证'), option('stop', '停止编排', false, true)];
  const queueNote = (root: HTMLElement) => within(root).queryByText(/^还有 \d+ 项待处理$/);
  const verifyDecision = (patch: Partial<DecisionView> = {}) =>
    decision({ kind: 'verify_failed', title: '验证失败', context: VERIFY_FAILED_CONTEXT, options: QUEUE_OPTIONS, ...patch });

  it.each([0, undefined, -1, 1.5, '2'])('排队数为 %s 时不显示排队提示', async (queued) => {
    const el = await renderModern({ ...modernRun(verifyDecision()), queuedDecisionCount: queued as number });
    expect(queueNote(el)).toBeNull();
    expect(el.textContent).not.toMatch(/还有 .* 项待处理/);
  });

  it.each([
    { label: '已处理', patch: { state: 'resolved' as const, choice: 'skip_verify' as const, resolvedAt: T0 + 60_000 }, runState: 'awaiting_decision' as const },
    { label: '已失效', patch: { state: 'superseded' as const }, runState: 'awaiting_decision' as const },
    { label: '仍待处理但编排已不在等待决策', patch: {}, runState: 'execution' as const },
  ])('当前决策$label时，即使仍有 2 项排队也不显示排队提示', async ({ patch, runState }) => {
    seedRuns(run({ state: runState, decisions: [verifyDecision(patch)], queuedDecisionCount: 2 }));
    render(<DecisionHarness />);
    await screen.findByTestId('decision-receipt');
    expect(queueNote(decisionCardEl())).toBeNull();
    expect(screen.queryByRole('group', { name: '决策选项' })).toBeNull();
  });

  it('并发入队 3 条待决：解决当前卡后经 orch:run 快照逐条激活下一卡，排队数 2 → 1 → 0，归零后提示消失', async () => {
    const cards = [1, 2, 3].map((n) => card({ id: `card-${n}`, cardKey: `TC-0${n}`, seq: n, execState: 'verifying' }));
    const pendingFor = (n: number): DecisionView => verifyDecision({
      id: `dec-verify-${n}`,
      taskCardId: `card-${n}`,
      createdAt: T0 + n * 1000,
      context: verifyFailedContext({
        check: `unit-${n}`, argv: ['cargo', 'test', '-p', `crate-${n}`], exit: 101, prior: '', healTokens: null, log: verifierEnvelope([`crate-${n} failed`]),
      }),
    });
    const resolvedFor = (n: number): DecisionView => ({ ...pendingFor(n), state: 'resolved', choice: 'skip_verify', resolvedAt: T0 + 60_000 + n, rev: 2 });
    const at = (rev: number, decisions: DecisionView[], queued: number, state: OrchestrationRunView['state'] = 'awaiting_decision') =>
      run({ state, resumeState: state === 'awaiting_decision' ? 'execution' : null, taskCards: cards, decisions, queuedDecisionCount: queued, rev });

    seedRuns(at(10, [pendingFor(1)], 2));
    fake.ipc.orchDecide
      .mockResolvedValueOnce(at(11, [resolvedFor(1)], 2))
      .mockResolvedValueOnce(at(13, [resolvedFor(1), resolvedFor(2)], 1))
      .mockResolvedValueOnce(at(15, [resolvedFor(1), resolvedFor(2), resolvedFor(3)], 0, 'execution'));
    render(<QueueHarness />);

    // 第 1 张激活：其余 2 张排队
    let active = await activeDecisionCard('dec-verify-1');
    expect(queueNote(active)?.textContent).toBe('还有 2 项待处理');
    fireEvent.click(modernChoice(active, 'skip_verify'));
    await waitFor(() => expect(within(decisionCardById('dec-verify-1')).getByTestId('decision-receipt')).toBeTruthy());
    // 已处理的卡不再提示排队，即使快照里仍有 2 项尚未激活
    expect(useOrchestrationStore.getState().runs[RUN_ID]?.queuedDecisionCount).toBe(2);
    expect(screen.queryByText(/还有 \d+ 项待处理/)).toBeNull();

    // orch:run 推送激活第 2 张：排队数 1
    await pushOrchRun(at(12, [resolvedFor(1), pendingFor(2)], 1));
    active = await activeDecisionCard('dec-verify-2');
    expect(queueNote(active)?.textContent).toBe('还有 1 项待处理');
    expect(queueNote(decisionCardById('dec-verify-1'))).toBeNull();
    fireEvent.click(modernChoice(active, 'skip_verify'));
    await waitFor(() => expect(within(decisionCardById('dec-verify-2')).getByTestId('decision-receipt')).toBeTruthy());
    expect(screen.queryByText(/还有 \d+ 项待处理/)).toBeNull();

    // orch:run 推送激活最后 1 张：排队数归零，提示条消失
    await pushOrchRun(at(14, [resolvedFor(1), resolvedFor(2), pendingFor(3)], 0));
    active = await activeDecisionCard('dec-verify-3');
    expect(queueNote(active)).toBeNull();
    expect(screen.queryByText(/还有 \d+ 项待处理/)).toBeNull();
    fireEvent.click(modernChoice(active, 'skip_verify'));
    await waitFor(() => expect(screen.getAllByTestId('decision-receipt')).toHaveLength(3));
    expect(screen.queryByRole('group', { name: '决策选项' })).toBeNull();
    expect(fake.ipc.orchDecide.mock.calls.map(([req]) => [req.decisionId, req.choice])).toEqual([
      ['dec-verify-1', 'skip_verify'],
      ['dec-verify-2', 'skip_verify'],
      ['dec-verify-3', 'skip_verify'],
    ]);
  });
});

const RISK_SOURCES: readonly string[] = [
  '../DecisionCard.tsx',
  '../DecisionDetails.tsx',
  '../decisionDetails.css',
  '../decisionPayload.ts',
  '../TaskFlowCard.tsx',
  '../orchMeta.ts',
  '../../../styles/chat.css',
  './review-risk-ui.test.tsx',
];

describe('评审决策与风险徽标 · 源码约束', () => {
  it.each(RISK_SOURCES)('零颜色字面量（FA-01）、不含内部编号或禁止词：%s', async (rel) => {
    const source = await readSource(rel);
    expect(source.length).toBeGreaterThan(500);
    const lines = source.split(/\r?\n/);
    expect(lines.filter((line) => HEX_LITERAL.test(line) || FUNC_LITERAL.test(line))).toEqual([]);
    expect(lines.filter((line) => FORBIDDEN.test(line))).toEqual([]);
  });
});
