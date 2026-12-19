/**
 * M2-FE-02 编排 Chat 卡片单测（m2-plan §1.6 / §1.8 / §3.2 / §0.8 · FA-07 / FA-09 / FA-15）：
 * - 每个编排 turn 恰好 1 个 `.turn-ctrl`；该 turn 的全部 Agent span 只出现在 TraceAccordion 内（折叠时主流中没有任何
 *   编排 span 卡；展开后 N 行 = turn.spans.length）；M1 非编排轮次渲染不变；未命中 run 时按需 orch_get。
 * - ProposalCompareCard：总闸关闭显示「D4：保留审查独立提案」（Q5 = A：角色展示为中立槽位名）；summary / approach / risks 对齐；R1 severity 标签。
 * - DecisionCard：选项与 options 一一对应、推荐项实心、requiresConfirm 二次确认、DECISION_STALE 刷新快照 + Toast +
 *   解除锁定、IME 组字保护与 2000 码点上限、远端外部审批（CONFIRMATION_REQUIRED · remote_redispatch）无 `--confirm` 类按钮、远端重试需核对勾选。
 * - TaskFlowCard：4 阶段、attempt k / limit、sandbox_artifact_read 预览与「✓ 与存档一致」、inScope = false 越界标红、只读。
 * - AgentSpanCard：span_tool_events 历史回读、> 200 条虚拟化（@tanstack/react-virtual）、usage 三态、step 徽标。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件与测试都不直接引用开发态 mock 目录，G0）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ArtifactContent,
  DecisionOption,
  DecisionView,
  OrchestrationRunView,
  Page,
  Project,
  ReviewRoundView,
  Role,
  SandboxArtifactReadReq,
  SandboxOutputView,
  SpanToolEvent,
  SpanView,
  StepKind,
  StepPhase,
  StepRef,
  StepView,
  TaskCardView,
  TurnView,
} from '../../../ipc/types';
import { resetArtifactStore } from '../../../state/artifacts';
import { TOOL_EVENTS_PAGE_LIMIT, resetChatStore, useChatStore } from '../../../state/chat';
import { resetOrchestrationStore, useOrchestrationStore } from '../../../state/orchestration';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { useToastStore } from '../../../state/toast';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { sha256Hex, utf8Encode } from '../../drawer/artifactVerify';
import { AgentSpanCard, TOOL_EVENT_ROW_HEIGHT } from '../AgentSpanCard';
import { DECISION_NOTE_MAX, DecisionCard } from '../DecisionCard';
import { ctrlHeadline, stepBadgeText } from '../orchMeta';
import { D4_KEEP_LABEL, ProposalCompareCard } from '../ProposalCompareCard';
import { parsePlanBlock, tagApproach } from '../proposalMeta';
import { formatTurnTime } from '../spanMeta';
import { ARCHIVE_VERIFY_TEXT, TaskFlowCard } from '../TaskFlowCard';
import { TurnList } from '../TurnList';

const fake = vi.hoisted(() => ({
  ipc: {
    sessionDetail: vi.fn(),
    transcriptPage: vi.fn(),
    spanToolEvents: vi.fn(),
    orchGet: vi.fn(),
    orchDecide: vi.fn(),
    orchInterrupt: vi.fn(),
    projectWriteLockStatus: vi.fn(),
    projectWorktreeList: vi.fn(),
    sandboxMergeOutputs: vi.fn(),
    sandboxMergePreview: vi.fn(),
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

/* ───────────────────────── 夹具 ───────────────────────── */

const PROJECT: Project = {
  id: 'p-1',
  name: 'arrangement-studio',
  rootPath: 'D:\\work\\arrangement-studio',
  uiCollapsed: false,
  sortOrder: 0,
  createdAt: 0,
  remoteProjectId: 'arr-m2',
};

const T0 = Date.UTC(2026, 10, 29, 2, 0, 0);
const RUN_ID = 'orch-1';
const CAPS_NONE = { file: false, mcp: false, skill: false, usage: false, duration: false };
const CAPS_ALL = { file: true, mcp: true, skill: false, usage: true, duration: true };
/** M1-F01：经 TurnList 渲染的 DecisionCard / ProposalCompareCard 是 React.lazy 独立 chunk，首帧可能先出骨架屏。 */
const LAZY_WAIT = { timeout: 5000 } as const;

function span(overrides: Partial<SpanView> = {}): SpanView {
  return {
    id: 'sp-plain',
    sessionId: 's-1',
    turnId: 't-plain',
    parentSpanId: null,
    role: 'controller',
    provider: 'google',
    executable: 'agy',
    modelAlias: 'hydrogen',
    cliModel: 'gemini-hydrogen-low',
    effort: 'low',
    execNode: 'local',
    runner: 'local',
    state: 'done',
    queuedAt: T0,
    startedAt: T0 + 400,
    endedAt: T0 + 8800,
    exitCode: 0,
    errorCode: null,
    errorMessage: null,
    finalText: '单轮回复',
    transcriptLines: 3,
    transcriptSha256: 'a'.repeat(64),
    parserCaps: CAPS_NONE,
    remoteJobId: null,
    remoteState: null,
    rev: 3,
    ...overrides,
  };
}

const IDENTITY: Readonly<Record<Role, Partial<SpanView>>> = {
  controller: { provider: 'google', executable: 'agy', modelAlias: 'hydrogen', cliModel: 'gemini-hydrogen-low', effort: 'low', execNode: 'local', runner: 'local' },
  // 远端 span 使用中立的远端节点与通用传输 ID（V1.2：任意非本机 runner 即远端），不写死具体传输插件
  claude: { provider: 'anthropic', executable: 'claude', modelAlias: 'opus', cliModel: 'claude-opus', effort: 'xhigh', execNode: 'linux-1', runner: 'linux-ssh', remoteJobId: 'task-claude', remoteState: 'succeeded' },
  gemini: { provider: 'google', executable: 'agy', modelAlias: 'carbon', cliModel: 'gemini-carbon-high', effort: 'high', execNode: 'local', runner: 'local' },
  codex: { provider: 'openai', executable: 'codex', modelAlias: 'sol', cliModel: 'gpt-sol-high', effort: 'high', execNode: 'local', runner: 'local' },
};

const PHASE: Readonly<Record<StepKind, StepPhase>> = {
  triage_review: 'triage',
  proposal: 'planning',
  r1_review: 'planning',
  synthesis: 'planning',
  r2_review: 'assign_tasks',
  card_revision: 'assign_tasks',
  execution: 'execution',
  r3_review: 'execution',
  summary: 'reporting',
};

function orchSpan(
  id: string,
  role: Role,
  kind: StepKind,
  runId: string,
  overrides: Partial<SpanView> = {},
  ref: Partial<StepRef> = {},
): SpanView {
  return span({
    id,
    role,
    ...IDENTITY[role],
    finalText: `${role} ${kind} 原话`,
    dispatchedAt: T0 + 120,
    usage: null,
    step: { runId, stepId: `${id}-step`, phase: PHASE[kind], kind, round: 1, attempt: 1, taskCardKey: null, ...ref },
    ...overrides,
  });
}

function stepOf(source: SpanView, seq: number, overrides: Partial<StepView> = {}): StepView {
  const ref = source.step as StepRef;
  return {
    id: ref.stepId,
    seq,
    phase: ref.phase,
    kind: ref.kind,
    role: source.role,
    round: ref.round,
    attempt: ref.attempt,
    taskCardId: null,
    subjectStepId: null,
    spanId: source.id,
    state: source.state === 'running' ? 'running' : 'done',
    outputSummary: null,
    outputError: null,
    createdAt: source.queuedAt,
    startedAt: source.startedAt,
    endedAt: source.endedAt,
    ...overrides,
  };
}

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
    r2Note: '已核对通过。',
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

function review(overrides: Partial<ReviewRoundView> & Pick<ReviewRoundView, 'id' | 'gate'>): ReviewRoundView {
  return {
    round: 1,
    reviewerRole: 'gemini',
    reviewerStepId: 'st-review',
    subjectStepId: null,
    taskCardId: null,
    verdict: 'pass',
    points: [],
    authorizedByDecisionId: null,
    createdAt: T0 + 1000,
    decidedAt: T0 + 2000,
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

const FUSE_OPTIONS: DecisionOption[] = [
  option('authorize_extra_round', '授权追加 1 轮', true, true),
  option('accept_current', '采纳当前产出（保留在沙箱 · 合入归 M4）', false, true),
  option('replan', '重新规划', false, false, 'replan 已达上限（1 次）'),
  option('stop', '停止', false, true),
];

const TASKCARD_OPTIONS: DecisionOption[] = [
  option('revise_once', '修订一次', true),
  option('force_dispatch', '强制派发', false, true),
  option('stop', '停止', false, true),
];

function decision(overrides: Partial<DecisionView> = {}): DecisionView {
  return {
    id: 'dec-1',
    kind: 'r3_fuse',
    state: 'pending',
    taskCardId: 'card-1',
    stepId: null,
    anchorSpanId: null,
    title: 'R3 交付审查达 2/2 轮硬上限（已熔断）',
    context: '第 2 轮仍缺少**重载后**的比对日志。',
    options: FUSE_OPTIONS,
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
    turnId: 't-orch',
    projectId: 'p-1',
    state: 'completed',
    resumeState: null,
    mode: 'auto',
    execution: 'sandbox',
    writeIsolation: 'write_lock',
    triage: { level: 'L3', scoreX10: 86, reasons: ['跨模块改动'], band: 'clear', llmReviewed: false, llmSpanId: null },
    route: [
      { slot: null, seat: null, adjustments: [], role: 'controller', alias: 'hydrogen', effort: 'low', node: 'local', runner: 'local', source: 'default', adjustment: null },
      { slot: null, seat: null, adjustments: [], role: 'claude', alias: 'opus', effort: 'xhigh', node: 'linux-1', runner: 'linux-ssh', source: 'tier', adjustment: null },
      { slot: null, seat: null, adjustments: [], role: 'gemini', alias: 'carbon', effort: 'high', node: 'local', runner: 'local', source: 'tier', adjustment: null },
      { slot: null, seat: null, adjustments: [], role: 'codex', alias: 'sol', effort: 'high', node: 'local', runner: 'local', source: 'tier', adjustment: null },
    ],
    routeAdjustments: [],
    smdp: null,
    review: { master: true, r1: true, r2: true, r3: true, r3Limit: 2 },
    aliasesRevision: 'rev-1',
    steps: [],
    taskCards: [],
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
    rev: 5,
    ...overrides,
  };
}

function turnFor(target: OrchestrationRunView, spans: SpanView[], overrides: Partial<TurnView> = {}): TurnView {
  return {
    id: target.turnId,
    seq: 1,
    userPrompt: '梳理 IPC 契约与过程事件回读，比较双提案并交付验收结果。',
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

function planText(lead: string, plan: Record<string, unknown>): string {
  return `${lead}\n\n\`\`\`json arrangement-plan/v1\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n`;
}

const CLAUDE_PLAN = planText('Claude 提案说明。', {
  summary: 'Claude：先冻结 bindings，再逐命令比对。',
  approach: ['冻结 bindings', '逐命令比对请求响应'],
  risks: ['字段漂移'],
  taskCards: [{ key: 'TC-01', title: '契约回读', goal: '逐命令比对' }],
});
const GEMINI_PLAN = planText('Gemini 独立提案。', {
  summary: 'Gemini：从重载后的过程事件反向检查序列化。',
  approach: ['重载后反向检查序列化', '冻结 bindings'],
  risks: ['重载时序'],
  taskCards: [],
});
const SYNTH_PLAN = planText('综合说明。', {
  summary: '综合：先冻结契约，再做重载对照。',
  approach: ['冻结 bindings', '重载后反向检查序列化', '新增重启对照'],
  risks: [],
  taskCards: [{ key: 'TC-01', title: '补齐契约回读验收', goal: '验证' }],
});
const SUMMARY = '## 中控汇报\n\n双提案已融合，R2 与 R3 均通过。沙箱产出已归档，未修改项目。';

function doneScenario(runId = 'orch-done', turnId = 't-orch-done', seq = 1) {
  const at = (n: number): Partial<SpanView> => ({ queuedAt: T0 + n, startedAt: T0 + n + 200, endedAt: T0 + n + 3000 });
  const mk = (suffix: string, role: Role, kind: StepKind, extra: Partial<SpanView> = {}, ref: Partial<StepRef> = {}) =>
    orchSpan(`${runId}-${suffix}`, role, kind, runId, { turnId, ...extra }, ref);
  const spans = [
    mk('claude', 'claude', 'proposal', { ...at(100), finalText: CLAUDE_PLAN, remoteJobId: `task-${runId}-1` }),
    mk('gemini', 'gemini', 'proposal', { ...at(100), finalText: GEMINI_PLAN }),
    mk('r1', 'gemini', 'r1_review', at(4000)),
    mk('synth', 'claude', 'synthesis', { ...at(8000), finalText: SYNTH_PLAN, remoteJobId: `task-${runId}-2` }),
    mk('r2', 'gemini', 'r2_review', at(12000)),
    mk('exec', 'codex', 'execution', at(16000), { taskCardKey: 'TC-01' }),
    mk('r3', 'claude', 'r3_review', { ...at(20000), remoteJobId: `task-${runId}-3` }, { taskCardKey: 'TC-01' }),
    mk('summary', 'controller', 'summary', { ...at(24000), finalText: SUMMARY }),
  ];
  const cardId = `${runId}-card`;
  const steps = spans.map((item, index) => stepOf(item, index + 1, item.step?.taskCardKey ? { taskCardId: cardId } : {}));
  const target = run({
    id: runId,
    turnId,
    state: 'completed',
    endedAt: T0 + 27_000,
    summarySpanId: `${runId}-summary`,
    steps,
    taskCards: [
      card({
        id: cardId,
        outputs: [{ relPath: 'docs/acceptance.md', changeKind: 'added', inScope: true, sha256: 'b'.repeat(64), bytes: 41, attempt: 1 }],
      }),
    ],
    reviews: [
      review({
        id: `${runId}-rv1`,
        gate: 'r1',
        subjectStepId: steps[0].id,
        verdict: 'changes_requested',
        points: [
          { severity: 'major', text: '补充重载前后的逐字段比对', ref: null },
          { severity: 'minor', text: '统一术语', ref: null },
        ],
      }),
      review({ id: `${runId}-rv2`, gate: 'r2', taskCardId: cardId, verdict: 'pass' }),
      review({ id: `${runId}-rv3`, gate: 'r3', reviewerRole: 'claude', taskCardId: cardId, verdict: 'pass' }),
    ],
    decisions: [
      decision({
        id: `${runId}-dec`,
        kind: 'd4_plan_dispute',
        state: 'resolved',
        taskCardId: null,
        title: 'R1 两轮后仍有阻断分歧',
        options: [
          option('synthesize_with_dispute', '综合并标注分歧', true),
          option('adopt_claude', '采纳 Claude 提案'),
          option('stop', '停止', false, true),
        ],
        choice: 'synthesize_with_dispute',
        note: '保留分歧清单',
        createdAt: T0 + 6000,
        resolvedAt: T0 + 7000,
        rev: 2,
      }),
    ],
  });
  return { run: target, turn: turnFor(target, spans, { id: turnId, seq, replyText: SUMMARY }) };
}

function planningScenario(runId = 'orch-live', turnId = 't-orch-live', seq = 2) {
  const live: Partial<SpanView> = {
    state: 'running',
    endedAt: null,
    exitCode: null,
    finalText: null,
    transcriptSha256: null,
    queuedAt: T0 + 100,
    startedAt: T0 + 500,
  };
  const spans = [
    orchSpan(`${runId}-claude`, 'claude', 'proposal', runId, { turnId, ...live, remoteState: 'running' }),
    orchSpan(`${runId}-gemini`, 'gemini', 'proposal', runId, { turnId, ...live }),
  ];
  const target = run({ id: runId, turnId, state: 'planning', steps: spans.map((item, index) => stepOf(item, index + 1)) });
  return { run: target, turn: turnFor(target, spans, { id: turnId, seq }) };
}

const PLAIN_TURN: TurnView = {
  id: 't-plain',
  seq: 3,
  userPrompt: '直接问中控',
  refs: [],
  createdAt: T0,
  replyText: '单轮回复',
  spans: [span()],
};

function seedRuns(...runs: OrchestrationRunView[]): void {
  for (const item of runs) useOrchestrationStore.getState().applyRunEvent(item);
}

function seedChat(spans: SpanView[]): void {
  useChatStore.setState({
    sessionId: 's-1',
    status: 'ready',
    turns: [{ id: 't-1', seq: 1, userPrompt: 'x', refs: [], createdAt: T0, replyText: null, spans }],
    latestSpans: Object.fromEntries(spans.map((item) => [item.id, item])),
  });
}

function toolEvent(index: number, spanId: string, shape: SpanToolEvent['shape'], title: string, target: string | null): SpanToolEvent {
  return {
    id: `ev-${spanId}-${index}`,
    spanId,
    shape,
    title,
    target,
    durationMs: 10 + index,
    tokensIn: null,
    tokensOut: null,
    ok: true,
    callId: `call-${index}`,
    sourceSeq: index + 1,
    occurredAt: T0 + index,
  };
}

function page(items: SpanToolEvent[]): Page<SpanToolEvent> {
  return { items, nextCursor: null, truncated: false };
}

function artifact(relPath: string, text: string, sha256: string): ArtifactContent {
  return {
    projectId: 'p-1',
    relPath,
    bytes: utf8Encode(text).length,
    sha256,
    mime: 'text/markdown',
    kind: 'text',
    encoding: 'utf8',
    content: text,
    truncated: false,
    utf8Lossy: false,
  };
}

/** 决策卡订阅 store 中的 run（提交 / 刷新后自动换成最新快照）。 */
function DecisionHarness({ anchor = null }: { anchor?: SpanView | null }) {
  const current = useOrchestrationStore((state) => state.runs[RUN_ID]);
  if (!current) return null;
  return (
    <DecisionCard
      run={current}
      decision={current.decisions[0]}
      card={current.taskCards[0] ?? null}
      anchor={anchor}
    />
  );
}

function decisionCardEl(): HTMLElement {
  const el = document.querySelector('.decision-card');
  if (!el) throw new Error('决策卡未渲染');
  return el as HTMLElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
  resetChatStore();
  resetWorkspaceStore();
  resetUiStore();
  resetArtifactStore();
  resetOrchestrationStore();
  useToastStore.getState().clear();
  fake.ipc.transcriptPage.mockImplementation(async () => ({ lines: [], lastSeq: -1, eof: true }));
  fake.ipc.orchGet.mockImplementation(async () => {
    throw { code: 'NOT_FOUND', message: 'run not found', retryable: false };
  });
  fake.ipc.spanToolEvents.mockImplementation(async () => page([]));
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

describe('orchMeta', () => {
  it('parsePlanBlock 取最后一个完整 arrangement-plan/v1 块；坏 JSON / 无块返回 null', () => {
    const doc = parsePlanBlock(`${CLAUDE_PLAN}\n${SYNTH_PLAN}`);
    expect(doc?.summary).toBe('综合：先冻结契约，再做重载对照。');
    expect(doc?.approach).toEqual(['冻结 bindings', '重载后反向检查序列化', '新增重启对照']);
    expect(parsePlanBlock('```json arrangement-plan/v1\n{ broken\n```')).toBeNull();
    expect(parsePlanBlock('没有围栏块')).toBeNull();
    expect(parsePlanBlock('```json arrangement-plan/v1\n{"summary":"未闭合"}')).toBeNull();
    expect(tagApproach(['冻结 bindings', 'x', '逐命令比对请求响应'], ['冻结 bindings', '逐命令比对请求响应'], ['冻结 bindings']).map((item) => item.source))
      .toEqual(['both', 'fused', 'claude']);
  });

  it('stepBadgeText：R3 · TC-01 · 2/2；无 run 时不臆造上限', () => {
    const ref: StepRef = { runId: RUN_ID, stepId: 's', phase: 'execution', kind: 'r3_review', round: 2, attempt: 2, taskCardKey: 'TC-01' };
    expect(stepBadgeText(ref, run({ taskCards: [card()] }))).toBe('R3 · TC-01 · 2/2');
    expect(stepBadgeText(ref, null)).toBe('R3 · TC-01 · 第 2 轮');
    expect(stepBadgeText({ ...ref, kind: 'execution', round: 1 }, run({ taskCards: [card()] }))).toBe('执行 · TC-01 · attempt 2/2');
    expect(stepBadgeText({ ...ref, kind: 'proposal', taskCardKey: null })).toBe('提案');
  });

  it('ctrlHeadline：§3.2「<level>（<score>/10）· <阶段>」；未分级时仍用「 · 」分隔', () => {
    expect(ctrlHeadline('Hydrogen', 'L3（8.6/10）', '已完成')).toBe('中控单出口汇报 · Hydrogen · L3（8.6/10）· 已完成');
    expect(ctrlHeadline('中控', '未分级', '规划中')).toBe('中控单出口汇报 · 中控 · 未分级 · 规划中');
  });
});

/* ───────────────────────── 单出口与折叠原话 ───────────────────────── */

describe('OrchestrationTurn · 单出口与 TraceAccordion', () => {
  it('interrupts active subordinates immediately, but requires confirmation to stop the whole run', async () => {
    const live = planningScenario();
    const paused = {
      ...live.run,
      rev: live.run.rev + 1,
      state: 'awaiting_decision' as const,
      steps: live.run.steps.map((step) => step.role === 'gemini' ? { ...step, state: 'cancelled' as const } : step),
    };
    seedRuns(live.run);
    fake.ipc.orchInterrupt.mockResolvedValue(undefined);
    fake.ipc.orchGet.mockResolvedValueOnce(paused).mockResolvedValueOnce({ ...paused, state: 'cancelled', rev: paused.rev + 1 });
    render(<TurnList turns={[live.turn]} project={PROJECT} />);
    const subordinates = screen.getByRole('button', { name: '仅停下属' }) as HTMLButtonElement;
    const whole = screen.getByRole('button', { name: '中控全停' });
    expect(subordinates.disabled).toBe(false);
    expect(subordinates.title).toContain('保留规划席位与已落盘文件');
    fireEvent.click(subordinates);
    await waitFor(() => expect(screen.getByTestId('turn-ctrl-live').closest('[data-orch-state]')?.getAttribute('data-orch-state')).toBe('awaiting_decision'));
    expect(subordinates.disabled).toBe(true);
    expect(fake.ipc.orchInterrupt).toHaveBeenCalledExactlyOnceWith({ runId: live.run.id, scope: 'subordinates_only' });

    fireEvent.click(whole);
    let dialog = screen.getByRole('alertdialog', { name: /中控全停/ });
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(cancel, { key: 'Escape', keyCode: 229 });
    expect(screen.getByRole('alertdialog')).toBe(dialog);
    fireEvent.keyDown(cancel, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(fake.ipc.orchInterrupt).toHaveBeenCalledTimes(1);
    fireEvent.click(whole);
    dialog = screen.getByRole('alertdialog', { name: /中控全停/ });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认中控全停' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: '中断控制' })).toBeNull());
    expect(fake.ipc.orchInterrupt).toHaveBeenLastCalledWith({ runId: live.run.id, scope: 'whole_run' });
    expect(screen.getByRole('button', { name: '导出复盘 (.zip)' })).toBeTruthy();
  });

  it('每个编排 turn 恰好 1 个 .turn-ctrl；编排 span 100% 收拢在 TraceAccordion 内；M1 轮次不变', async () => {
    const done = doneScenario();
    const live = planningScenario();
    seedRuns(done.run, live.run);
    render(<TurnList turns={[done.turn, live.turn, PLAIN_TURN]} project={PROJECT} />);

    const orchTurns = document.querySelectorAll('.turn-orch');
    expect(orchTurns).toHaveLength(2);
    for (const el of orchTurns) expect(el.querySelectorAll('.turn-ctrl')).toHaveLength(1);
    expect(document.querySelectorAll('.turn-ctrl')).toHaveLength(2);
    // 折叠时：主流中唯一的 span 卡属于 M1 非编排轮次
    const cards = document.querySelectorAll('.span-card');
    expect(cards).toHaveLength(1);
    expect(cards[0].getAttribute('data-span-id')).toBe('sp-plain');
    expect(cards[0].closest('.turn-orch')).toBeNull();
    expect(cards[0].closest('.trace-accordion')).toBeNull();

    const doneEl = document.querySelector('[data-run-id="orch-done"]') as HTMLElement;
    const ctrl = within(doneEl).getByTestId('turn-ctrl');
    expect(within(ctrl).getByTestId('turn-ctrl-title').textContent).toBe('中控单出口汇报 · Hydrogen · L3（8.6/10）· 已完成');
    expect(ctrl.querySelector('.tc-body .md')?.textContent).toContain('双提案已融合');
    expect(within(ctrl).queryByTestId('turn-ctrl-live')).toBeNull();
    const facts = within(ctrl).getByTestId('fact-strip').textContent ?? '';
    expect(facts).toContain('L3 · 8.6/10 · 规则评分明确');
    expect(facts).toContain('总闸开 · R1 开 · R2 开 · R3 开（上限 2 轮）');
    expect(facts).toContain('1 张 · 已通过 1');
    expect(facts).toContain('沙箱产出 1');
    // 内嵌卡片都挂在汇报块内部（双提案对比与决策卡为懒加载 chunk：等骨架屏换成真卡）
    expect(await within(ctrl).findByRole('region', { name: '双提案对比' }, LAZY_WAIT)).toBeTruthy();
    expect(ctrl.querySelectorAll('.task-flow-card')).toHaveLength(1);
    expect((await within(ctrl).findByTestId('decision-receipt', undefined, LAZY_WAIT)).textContent).toContain('综合并标注分歧');
    expect(ctrl.querySelector('[data-decision-skeleton], [data-proposal-skeleton]')).toBeNull();

    const toggle = within(ctrl).getByRole('button', { name: /幕后协作已完整归档 8 个 Agent 原话/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const rows = [...ctrl.querySelectorAll('.trace-accordion .ta-item')].map((el) => el.getAttribute('data-trace-span-id'));
    expect([...rows].sort()).toEqual(done.turn.spans.map((item) => item.id).sort());
    for (const row of ctrl.querySelectorAll<HTMLButtonElement>('.ta-row')) fireEvent.click(row);
    const orchCards = doneEl.querySelectorAll('.span-card');
    expect(orchCards).toHaveLength(done.turn.spans.length);
    for (const el of orchCards) expect(el.closest('.trace-accordion')).not.toBeNull();
    const r3Card = doneEl.querySelector('article[data-span-id="orch-done-r3"]') as HTMLElement;
    expect(within(r3Card).getByTestId('step-badge').textContent).toBe('R3 · TC-01 · 1/2');

    fireEvent.click(within(ctrl).getByRole('button', { name: '看并行时间轴' }));
    expect(useUiStore.getState().view).toBe('board');
    fireEvent.click(within(ctrl).getByRole('button', { name: '看编排画布' }));
    expect(useUiStore.getState().view).toBe('canvas');

    const liveEl = document.querySelector('[data-run-id="orch-live"]') as HTMLElement;
    expect(within(liveEl).getByTestId('turn-ctrl-title').textContent).toBe('中控单出口汇报 · Hydrogen · L3（8.6/10）· 规划中');
    expect(within(liveEl).getByTestId('turn-ctrl-live').textContent).toContain('并行 Planning：规划席位（linux-1）+ 审查席位独立提案…');
    expect(liveEl.querySelector('.tc-body')).toBeNull();
    expect(within(liveEl).getByRole('button', { name: /幕后协作已完整归档 2 个 Agent 原话/ })).toBeTruthy();
    expect(liveEl.querySelectorAll('.span-card')).toHaveLength(0);
  });

  it('store 未命中 run 时按需 loadRun（orch_get），返回后渲染头部与事实条', async () => {
    const done = doneScenario();
    fake.ipc.orchGet.mockImplementation(async () => done.run);
    render(<TurnList turns={[done.turn]} project={PROJECT} />);
    await waitFor(() => expect(fake.ipc.orchGet).toHaveBeenCalledWith({ runId: done.run.id }));
    await waitFor(() => expect(screen.getByTestId('turn-ctrl-title').textContent).toContain('L3（8.6/10）'));
    expect(screen.getByTestId('fact-strip')).toBeTruthy();
    expect(fake.ipc.orchGet).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('.turn-ctrl')).toHaveLength(1);
  });

  it('决策卡列表 pending 优先；等你拍板时阶段行指向待决策卡', async () => {
    const base = doneScenario('orch-fuse', 't-fuse', 1);
    const fuse: OrchestrationRunView = {
      ...base.run,
      state: 'awaiting_decision',
      resumeState: 'execution',
      endedAt: null,
      summarySpanId: null,
      decisions: [...base.run.decisions, decision({ id: 'dec-fuse', taskCardId: base.run.taskCards[0].id, createdAt: T0 + 30_000 })],
    };
    seedRuns(fuse);
    render(<TurnList turns={[turnFor(fuse, base.turn.spans, { replyText: null, replySpanId: null })]} project={PROJECT} />);
    // 决策卡为懒加载 chunk：先等两张真卡替换骨架屏，再断言排序
    await waitFor(() => expect(document.querySelectorAll('[data-decision-skeleton]')).toHaveLength(0), LAZY_WAIT);
    const cards = document.querySelectorAll('.decision-card');
    expect([...cards].map((el) => el.getAttribute('data-decision-state'))).toEqual(['pending', 'resolved']);
    expect(within(cards[0] as HTMLElement).getByTestId('decision-title').textContent).toBe(
      'Awaiting decision · R3 交付审查达 2/2 轮硬上限（已熔断）',
    );
    expect(screen.getByTestId('turn-ctrl-live').textContent).toContain('等你拍板：R3 交付审查达 2/2 轮硬上限（已熔断）');
    expect(screen.getByTestId('turn-ctrl-title').textContent).toContain('等你拍板');
  });
});

/* ───────────────────────── 双提案对比 ───────────────────────── */

describe('ProposalCompareCard', () => {
  function proposalRun(master: boolean) {
    const claude = orchSpan('pc-claude', 'claude', 'proposal', RUN_ID, { finalText: CLAUDE_PLAN });
    const gemini = orchSpan('pc-gemini', 'gemini', 'proposal', RUN_ID, { finalText: GEMINI_PLAN });
    const synth = orchSpan('pc-synth', 'claude', 'synthesis', RUN_ID, { finalText: SYNTH_PLAN });
    const steps = [stepOf(claude, 1), stepOf(gemini, 2), stepOf(synth, 4)];
    const r1Skipped: StepView = { ...stepOf(gemini, 3), id: 'pc-r1-skip', kind: 'r1_review', spanId: null, state: 'skipped' };
    const target = run({
      review: { master, r1: true, r2: true, r3: true, r3Limit: 2 },
      steps: master ? steps : [...steps, r1Skipped],
      reviews: master
        ? [
            review({
              id: 'pc-rv1',
              gate: 'r1',
              reviewerRole: 'claude',
              subjectStepId: steps[1].id,
              verdict: 'blocking',
              points: [
                { severity: 'minor', text: '命名统一', ref: null },
                { severity: 'blocking', text: '缺少重启场景', ref: '§2' },
                { severity: 'major', text: '需要逐字段比对', ref: 'TC-01' },
              ],
            }),
          ]
        : [],
    });
    return { target, spans: [claude, gemini, synth] };
  }

  it('总闸关闭：折叠态即显示「D4：保留审查独立提案」；展开后左右对齐 summary / approach / risks，R1 已短路', () => {
    const { target, spans } = proposalRun(false);
    render(<ProposalCompareCard run={target} spans={spans} />);
    expect(screen.getByTestId('d4-keep-badge').textContent).toBe(D4_KEEP_LABEL);
    expect(D4_KEEP_LABEL).toBe('审查已关：保留审查席位独立提案');
    const toggle = screen.getByRole('button', { name: /双提案对比/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('.pc-body')).toBeNull();

    fireEvent.click(toggle);
    const grid = screen.getByRole('table', { name: '规划席位与审查席位提案逐项对齐' });
    const claudeCells = grid.querySelectorAll('[data-side="claude"]');
    const geminiCells = grid.querySelectorAll('[data-side="gemini"]');
    expect(claudeCells).toHaveLength(4);
    expect(geminiCells).toHaveLength(4);
    expect(claudeCells[0].textContent).toContain('Claude：先冻结 bindings，再逐命令比对。');
    expect(geminiCells[0].textContent).toContain('Gemini：从重载后的过程事件反向检查序列化。');
    expect(claudeCells[1].textContent).toContain('逐命令比对请求响应');
    expect(geminiCells[2].textContent).toContain('重载时序');
    expect(claudeCells[3].textContent).toContain('TC-01');
    expect(screen.getByText(/R1 已短路：总闸关闭/)).toBeTruthy();
    expect(screen.getByText('独立提案')).toBeTruthy();
    const tagged = screen.getByRole('list', { name: '综合要点的采纳与融合' });
    expect([...tagged.querySelectorAll('.src-tag')].map((el) => el.textContent)).toEqual(['双方共识', '采纳审查席位', '融合新增']);
  });

  it('总闸开启：不显示 D4 徽标；R1 逐轮意见以 blocking / major / minor 标签呈现', () => {
    const { target, spans } = proposalRun(true);
    render(<ProposalCompareCard run={target} spans={spans} defaultOpen />);
    expect(screen.queryByTestId('d4-keep-badge')).toBeNull();
    expect(screen.getByRole('button', { name: /双提案对比/ }).textContent).toContain('blocking 1 · major 1 · minor 1');
    const r1 = document.querySelector('.pc-r1') as HTMLElement;
    expect([...r1.querySelectorAll('.sev-tag')].map((el) => el.textContent)).toEqual(['blocking', 'major', 'minor']);
    expect(r1.textContent).toContain('规划席位审阅审查席位提案');
    expect(r1.textContent).toContain('阻断');
  });
});

/* ───────────────────────── 决策卡 ───────────────────────── */

describe('DecisionCard', () => {
  it.each(['context', 'anchor', 'run'])('shows the D16 preservation banner from %s without altering backend options', (source) => {
    const options = [
      option('retry_step', '检查并清理后从安全断点重试'),
      option('replan', '由 Claude 重编任务卡', false, false, '已使用重新规划机会'),
      option('stop', '中控全停'),
    ];
    const errorCode = 'INTERRUPT_GUARD_TRIGGERED';
    const guarded = decision({
      kind: 'step_failure', title: '步骤已中断',
      context: source === 'context' ? 'D16：安全守卫中止了步骤。' : '步骤中断',
      options,
    });
    render(<DecisionCard
      decision={guarded}
      run={run({ state: 'awaiting_decision', errorCode: source === 'run' ? errorCode : null })}
      anchor={source === 'anchor' ? span({ errorCode }) : null}
    />);
    const banner = screen.getByRole('alert');
    expect(banner.textContent).toContain('安全守卫已触发');
    expect(banner.textContent).toContain('所有已落盘的有效沙箱产出均已保留，未回滚');
    const group = screen.getByRole('group', { name: '决策选项' });
    expect(within(group).getAllByRole('button').map((button) => [button.dataset.choice, button.textContent]))
      .toEqual(options.map(({ choice, label }) => [choice, label]));
    expect((within(group).getByRole('button', { name: options[1].label }) as HTMLButtonElement).disabled).toBe(true);
  });

  function fuseRun(): OrchestrationRunView {
    return run({
      state: 'awaiting_decision',
      resumeState: 'execution',
      taskCards: [card({ attempts: 2, execState: 'fused' })],
      reviews: [
        review({ id: 'r3-1', gate: 'r3', round: 1, reviewerRole: 'claude', taskCardId: 'card-1', verdict: 'changes_requested', createdAt: T0 + 20_000 }),
        review({ id: 'r3-2', gate: 'r3', round: 2, reviewerRole: 'claude', taskCardId: 'card-1', verdict: 'changes_requested', createdAt: T0 + 40_000 }),
      ],
      decisions: [decision()],
    });
  }

  function taskCardRun(): OrchestrationRunView {
    return run({
      state: 'awaiting_decision',
      resumeState: 'assign_tasks',
      taskCards: [card({ stage: 'r2_result', r2Result: 'returned', execState: 'pending', attempts: 0 })],
      decisions: [decision({ kind: 'd4_taskcard_dispute', title: 'R2 退回：确认下一步', context: '验收条件没有覆盖 webview 重载。', options: TASKCARD_OPTIONS })],
    });
  }

  it('选项与 DecisionView.options 一一对应：顺序 / label / 推荐实心 / disabledReason；R3 熔断卡标题', () => {
    seedRuns(fuseRun());
    render(<DecisionHarness />);
    const el = decisionCardEl();
    expect(within(el).getByTestId('decision-title').textContent).toBe('Awaiting decision · R3 交付审查达 2/2 轮硬上限（已熔断）');
    const group = within(el).getByRole('group', { name: '决策选项' });
    const buttons = within(group).getAllByRole('button') as HTMLButtonElement[];
    expect(buttons.map((button) => button.getAttribute('data-choice'))).toEqual(FUSE_OPTIONS.map((item) => item.choice));
    FUSE_OPTIONS.forEach((item, index) => expect(buttons[index].textContent).toContain(item.label));
    expect(buttons.filter((button) => button.classList.contains('btn-solid')).map((button) => button.dataset.choice)).toEqual([
      'authorize_extra_round',
    ]);
    expect(buttons[0].textContent).toContain('推荐');
    expect(buttons[3].classList.contains('btn-danger')).toBe(true);
    expect(buttons[2].disabled).toBe(true);
    expect(within(el).getByText('重新规划：replan 已达上限（1 次）')).toBeTruthy();
    expect(el.querySelector('.dc-context strong')?.textContent).toBe('重载后');
  });

  it('requiresConfirm：先弹二次确认（可返回），确认后才以 decision.rev 提交 orch_decide；处理后显示审计回执', async () => {
    const current = fuseRun();
    seedRuns(current);
    fake.ipc.orchDecide.mockImplementation(async () => ({
      ...current,
      state: 'execution',
      resumeState: null,
      rev: current.rev + 1,
      taskCards: [{ ...current.taskCards[0], r3ExtraRounds: 1, execState: 'running' }],
      decisions: [{ ...current.decisions[0], state: 'resolved', choice: 'authorize_extra_round', resolvedAt: T0 + 60_000, rev: 2 }],
    }));
    render(<DecisionHarness />);
    const el = decisionCardEl();
    const authorize = within(el).getByRole('button', { name: /授权追加 1 轮/ });
    fireEvent.click(authorize);
    expect(fake.ipc.orchDecide).not.toHaveBeenCalled();
    const dialog = within(el).getByRole('alertdialog');
    expect(dialog.textContent).toContain('授权追加 1 轮');
    fireEvent.click(within(dialog).getByRole('button', { name: '返回' }));
    expect(within(el).queryByRole('alertdialog')).toBeNull();
    expect(fake.ipc.orchDecide).not.toHaveBeenCalled();

    fireEvent.click(authorize);
    fireEvent.click(within(el).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1));
    expect(fake.ipc.orchDecide).toHaveBeenCalledWith({
      requestId: expect.any(String),
      runId: RUN_ID,
      decisionId: 'dec-1',
      rev: 1,
      choice: 'authorize_extra_round',
    });
    await waitFor(() => expect(screen.getByTestId('decision-receipt')).toBeTruthy());
    expect(screen.getByTestId('decision-receipt').textContent).toContain('授权追加 1 轮');
    // 授权后卡的上限变为 3，回执标题仍按熔断时的 2/2 轮记录
    expect(screen.getByTestId('decision-title').textContent).toBe('已处理 · R3 交付审查达 2/2 轮硬上限（已熔断）');
    expect(screen.queryByRole('group', { name: '决策选项' })).toBeNull();
    expect(useToastStore.getState().toasts.some((item) => item.tone === 'success')).toBe(true);
  });

  it('DECISION_STALE：store 经 orch_get 刷新快照，Toast 提示并解除提交锁定，随后以新 rev 重新决策', async () => {
    const current = taskCardRun();
    seedRuns(current);
    const refreshed: OrchestrationRunView = {
      ...current,
      rev: current.rev + 3,
      decisions: [{ ...current.decisions[0], rev: 2, context: '已有新的审阅结果。' }],
    };
    fake.ipc.orchDecide.mockRejectedValueOnce({ code: 'DECISION_STALE', message: 'Decision ID or revision is stale', retryable: false });
    fake.ipc.orchGet.mockImplementation(async () => refreshed);
    render(<DecisionHarness />);

    fireEvent.click(screen.getByRole('button', { name: /修订一次/ }));
    await waitFor(() => expect(fake.ipc.orchGet).toHaveBeenCalledWith({ runId: RUN_ID }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.some((item) => item.code === 'DECISION_STALE' && item.tone === 'warn')).toBe(true),
    );
    await waitFor(() => expect((screen.getByRole('button', { name: /修订一次/ }) as HTMLButtonElement).disabled).toBe(false));
    expect(useOrchestrationStore.getState().runs[RUN_ID].rev).toBe(refreshed.rev);
    expect(decisionCardEl().textContent).toContain('已有新的审阅结果。');

    fake.ipc.orchDecide.mockImplementationOnce(async () => ({
      ...refreshed,
      state: 'assign_tasks',
      resumeState: null,
      rev: refreshed.rev + 1,
      decisions: [{ ...refreshed.decisions[0], state: 'resolved', choice: 'revise_once', resolvedAt: T0 + 70_000, rev: 3 }],
    }));
    fireEvent.click(screen.getByRole('button', { name: /修订一次/ }));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(2));
    expect(fake.ipc.orchDecide.mock.calls[0][0]).toMatchObject({ rev: 1, choice: 'revise_once' });
    expect(fake.ipc.orchDecide.mock.calls[1][0]).toMatchObject({ rev: 2, choice: 'revise_once' });
    await waitFor(() => expect(screen.getByTestId('decision-receipt').textContent).toContain('修订一次'));
  });

  it('IME（FA-07）：组字期间 Enter / Ctrl+Enter 不提交、不截断；组字结束按码点裁到 2000；Ctrl+Enter 选择唯一推荐项', async () => {
    const current = taskCardRun();
    seedRuns(current);
    fake.ipc.orchDecide.mockImplementation(async () => ({
      ...current,
      state: 'assign_tasks',
      resumeState: null,
      rev: current.rev + 1,
      decisions: [{ ...current.decisions[0], state: 'resolved', choice: 'revise_once', note: '补充重载对照后再派发', resolvedAt: T0 + 80_000, rev: 2 }],
    }));
    render(<DecisionHarness />);
    const note = screen.getByRole('textbox', { name: /批注/ }) as HTMLTextAreaElement;

    fireEvent.compositionStart(note);
    fireEvent.change(note, { target: { value: 'bu chong' } });
    fireEvent.keyDown(note, { key: 'Enter', code: 'Enter', ctrlKey: true, keyCode: 229, isComposing: true });
    fireEvent.keyDown(note, { key: 'Enter', code: 'Enter', keyCode: 229, isComposing: true });
    expect(fake.ipc.orchDecide).not.toHaveBeenCalled();
    fireEvent.change(note, { target: { value: '字'.repeat(DECISION_NOTE_MAX + 5) } });
    expect(note.value).toHaveLength(DECISION_NOTE_MAX + 5);
    fireEvent.compositionEnd(note);
    expect(note.value).toHaveLength(DECISION_NOTE_MAX);
    expect(screen.getByTestId('decision-note-count').textContent).toBe('2,000 / 2,000');

    // 非组字：超长立即按 Unicode 码点裁剪（emoji 计 1）
    fireEvent.change(note, { target: { value: '😀'.repeat(DECISION_NOTE_MAX + 1) } });
    expect(Array.from(note.value)).toHaveLength(DECISION_NOTE_MAX);

    fireEvent.change(note, { target: { value: '  补充重载对照后再派发  ' } });
    fireEvent.keyDown(note, { key: 'Enter', code: 'Enter', ctrlKey: true, keyCode: 13 });
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1));
    expect(fake.ipc.orchDecide).toHaveBeenCalledWith({
      requestId: expect.any(String),
      runId: RUN_ID,
      decisionId: 'dec-1',
      rev: 1,
      choice: 'revise_once',
      note: '补充重载对照后再派发',
    });
    await waitFor(() => expect(screen.getByTestId('decision-receipt').textContent).toContain('补充重载对照后再派发'));
  });

  it('远端外部审批（远端锚点 · CONFIRMATION_REQUIRED）：只有说明，没有任何 --confirm 类按钮；旧勾选不作为确认凭据', async () => {
    const anchor = span({
      id: 'sp-blocked',
      role: 'claude',
      ...IDENTITY.claude,
      state: 'failed',
      finalText: null,
      errorCode: 'CONFIRMATION_REQUIRED',
      errorMessage: 'exit 3',
      remoteJobId: 'task-blocked-1',
      remoteState: 'blocked',
    });
    const current = run({
      state: 'awaiting_decision',
      resumeState: 'planning',
      decisions: [
        decision({
          kind: 'step_failure',
          taskCardId: null,
          anchorSpanId: 'sp-blocked',
          title: 'Claude 提案步骤失败',
          context: '远端返回 exit 3（需要人工确认）。旧任务 `task-blocked-1`。',
          options: [
            option('retry_step', '重试该步骤（新建远端任务）'),
            option('resume', '补传 --confirm 后继续'),
            option('stop', '停止', false, true),
          ],
        }),
      ],
    });
    seedRuns(current);
    fake.ipc.orchDecide.mockImplementation(async () => ({
      ...current,
      state: 'planning',
      resumeState: null,
      rev: current.rev + 1,
      decisions: [{ ...current.decisions[0], state: 'resolved', choice: 'retry_step', resolvedAt: T0 + 90_000, rev: 2 }],
    }));
    render(<DecisionHarness anchor={anchor} />);
    const el = decisionCardEl();
    expect(within(el).getByTestId('decision-confirm-required').textContent).toContain('请在承载该任务的远端处理后再重试该步骤');
    for (const button of within(el).getAllByRole('button')) {
      expect(`${button.textContent ?? ''} ${button.getAttribute('aria-label') ?? ''} ${button.className}`).not.toMatch(/--confirm/);
    }
    expect(el.querySelector('[class*="--confirm"]')).toBeNull();
    const group = within(el).getByRole('group', { name: '决策选项' });
    expect(within(group).getAllByRole('button').map((button) => button.getAttribute('data-choice'))).toEqual(['retry_step', 'stop']);
    expect(group.querySelector('[data-choice="resume"]')?.tagName).toBe('SPAN');

    const retry = within(group).getByRole('button', { name: /重试该步骤/ }) as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    fireEvent.click(retry);
    expect(fake.ipc.orchDecide).not.toHaveBeenCalled();
    fireEvent.click(within(el).getByRole('checkbox', { name: /我已核对远端旧任务/ }));
    expect(retry.disabled).toBe(false);
    fireEvent.click(retry);
    await waitFor(() =>
      expect(fake.ipc.orchDecide).toHaveBeenCalledWith({
        requestId: expect.any(String),
        runId: RUN_ID,
        decisionId: 'dec-1',
        rev: 1,
        choice: 'retry_step',
      }),
    );
  });

  it('无锚点 / 无 job ID 且命中 Rust 真实后端上下文（ConfirmationRequired + 远端管理端文案）时识别为外部审批；本机锚点永不触发', () => {
    const current = run({
      state: 'awaiting_decision',
      resumeState: 'planning',
      decisions: [
        decision({
          kind: 'step_failure',
          anchorSpanId: null,
          context: '失败码 ConfirmationRequired · 请核对 远端管理端 中的任务与操作。',
        }),
      ],
    });
    seedRuns(current);
    render(<DecisionHarness anchor={null} />);
    const el = decisionCardEl();
    expect(within(el).getByTestId('decision-confirm-required').textContent).toContain('请在承载该任务的远端处理后再重试该步骤');
    cleanup();

    const localSpan = span({ id: 'sp-local-confirm', runner: 'local', errorCode: 'CONFIRMATION_REQUIRED' });
    render(<DecisionHarness anchor={localSpan} />);
    expect(within(decisionCardEl()).queryByTestId('decision-confirm-required')).toBeNull();
  });

  it('CONFIRMATION_REQUIRED：ConfirmGate 展示档位 / 原因 / 摘要并锁定其余输入；确认后以同一 requestId 回传 options.confirm', async () => {
    const current = taskCardRun();
    seedRuns(current);
    const digest = 'c3'.repeat(32);
    fake.ipc.orchDecide
      .mockRejectedValueOnce({
        code: 'CONFIRMATION_REQUIRED',
        message: 'Confirmation required',
        retryable: false,
        detail: {
          confirm: { reason: 'accept_blocking_review', digest },
          tier: 't2',
          summary: '强制派发：R2 仍有阻断意见（--confirm=yes）',
        },
      })
      .mockImplementationOnce(async () => ({
        ...current,
        state: 'execution',
        resumeState: null,
        rev: current.rev + 1,
        decisions: [
          { ...current.decisions[0], state: 'resolved', choice: 'force_dispatch', note: '已人工核对', resolvedAt: T0 + 95_000, rev: 2 },
        ],
      }));
    render(<DecisionHarness />);
    const el = decisionCardEl();
    const note = within(el).getByRole('textbox', { name: /批注/ }) as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: '已人工核对' } });
    // requiresConfirm：先过纯前端二次确认
    fireEvent.click(within(el).getByRole('button', { name: /强制派发/ }));
    fireEvent.click(within(el).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1));
    const first = fake.ipc.orchDecide.mock.calls[0][0] as Record<string, unknown>;
    expect(first).toMatchObject({ rev: 1, choice: 'force_dispatch', note: '已人工核对' });
    expect(first.options).toBeUndefined();

    const gate = await within(el).findByRole('alertdialog', { name: /强制派发/ });
    expect(gate.getAttribute('data-reason')).toBe('accept_blocking_review');
    expect(within(gate).getByTestId('confirm-gate-tier').textContent).toBe('T2');
    expect(within(gate).getByTestId('confirm-gate-facts').textContent).toContain('带阻断意见接受');
    expect(within(gate).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(digest);
    expect(el.textContent).not.toMatch(/--confirm/);
    expect(document.activeElement).toBe(within(gate).getByRole('button', { name: '返回' }));
    // 等待服务端确认期间：选项与批注锁定，快捷键不能代替 ConfirmGate 确认
    expect((within(el).getByRole('button', { name: /修订一次/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(note.disabled).toBe(true);
    fireEvent.keyDown(note, { key: 'Enter', code: 'Enter', ctrlKey: true, keyCode: 13 });
    expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1);

    fireEvent.click(within(gate).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(2));
    expect(fake.ipc.orchDecide.mock.calls[1][0]).toEqual({
      ...first,
      options: { confirm: { reason: 'accept_blocking_review', digest } },
    });
    await waitFor(() => expect(screen.getByTestId('decision-receipt').textContent).toContain('强制派发'));
  });

  it('CONFIRMATION_REQUIRED →「返回」：放弃本次服务端确认，选项与批注恢复可用', async () => {
    seedRuns(taskCardRun());
    fake.ipc.orchDecide.mockRejectedValueOnce({
      code: 'CONFIRMATION_REQUIRED',
      message: 'Confirmation required',
      retryable: false,
      detail: { reason: 'accept_blocking_review', digest: 'd4'.repeat(32), tier: 't3' },
    });
    render(<DecisionHarness />);
    const el = decisionCardEl();
    fireEvent.click(within(el).getByRole('button', { name: /修订一次/ }));
    const gate = await within(el).findByRole('alertdialog', { name: /修订一次/ });
    expect((within(gate).getByRole('button', { name: '确认提交' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(gate).getByRole('button', { name: '返回' }));
    expect(within(el).queryByRole('alertdialog')).toBeNull();
    expect((within(el).getByRole('button', { name: /修订一次/ }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(el).getByRole('textbox', { name: /批注/ }) as HTMLTextAreaElement).disabled).toBe(false);
    expect(fake.ipc.orchDecide).toHaveBeenCalledTimes(1);
  });

  it('DECISION_STALE：已被其他渠道处理时显示「已由 <渠道 · 设备> 于 <时间> 处理」，并保留批注草稿', async () => {
    const current = taskCardRun();
    seedRuns(current);
    const resolvedAt = T0 + 120_000;
    fake.ipc.orchDecide.mockRejectedValueOnce({
      code: 'DECISION_STALE',
      message: 'Decision ID or revision is stale',
      retryable: false,
      detail: { actorChannel: 'desktop', actorDeviceId: 'dev-from-detail', resolvedAt: T0 + 1 },
    });
    fake.ipc.orchGet.mockImplementation(async () => ({
      ...current,
      state: 'assign_tasks',
      resumeState: null,
      rev: current.rev + 2,
      decisions: [
        {
          ...current.decisions[0],
          state: 'resolved',
          choice: 'stop',
          resolvedAt,
          resolvedByChannel: 'companion_relay',
          resolvedByDeviceId: 'dev-7',
          rev: 2,
        },
      ],
    }));
    render(<DecisionHarness />);
    fireEvent.change(screen.getByRole('textbox', { name: /批注/ }), { target: { value: '  先补齐重载对照  ' } });
    fireEvent.click(screen.getByRole('button', { name: /修订一次/ }));

    const actor = await screen.findByTestId('decision-stale-actor');
    // 决策视图上的处理方（resolvedBy*）优先于错误 detail
    expect(actor.textContent).toBe(`已由 随行设备（中继） · 设备 dev-7 于 ${formatTurnTime(resolvedAt)} 处理`);
    expect(actor.querySelector('time')?.getAttribute('dateTime')).toBe(new Date(resolvedAt).toISOString());
    expect(screen.getByTestId('decision-stale').textContent).toContain('本卡不再接受提交');
    expect(screen.getByTestId('decision-stale-draft').textContent).toContain('先补齐重载对照');
    expect(screen.queryByRole('group', { name: '决策选项' })).toBeNull();
    const warn = useToastStore.getState().toasts.find((item) => item.code === 'DECISION_STALE');
    expect(warn?.message).toContain('已由 随行设备（中继） · 设备 dev-7');
    expect(warn?.message).toContain('批注已保留');
  });

  it('DECISION_STALE：决策仍待处理（版本变化）时回退到错误 detail 的处理方，草稿留在输入框', async () => {
    const current = taskCardRun();
    seedRuns(current);
    const resolvedAt = T0 + 130_000;
    fake.ipc.orchDecide.mockRejectedValueOnce({
      code: 'ORCH_INVALID_TRANSITION',
      message: 'Decision changed',
      retryable: false,
      detail: { actorChannel: 'desktop', actorDeviceId: 'dev-1', resolvedAt },
    });
    fake.ipc.orchGet.mockImplementation(async () => ({
      ...current,
      rev: current.rev + 1,
      decisions: [{ ...current.decisions[0], rev: 2 }],
    }));
    render(<DecisionHarness />);
    const note = screen.getByRole('textbox', { name: /批注/ }) as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: '保留这段批注' } });
    fireEvent.click(screen.getByRole('button', { name: /修订一次/ }));

    const actor = await screen.findByTestId('decision-stale-actor');
    expect(actor.textContent).toBe(`已由 桌面端 · 设备 dev-1 于 ${formatTurnTime(resolvedAt)} 处理`);
    expect(screen.getByTestId('decision-stale').textContent).toContain('你的批注草稿已保留在下方输入框');
    await waitFor(() => expect((screen.getByRole('button', { name: /修订一次/ }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByRole('textbox', { name: /批注/ }) as HTMLTextAreaElement).value).toBe('保留这段批注');
  });
});

/* ───────────────────────── 任务卡流转 ───────────────────────── */

describe('TaskFlowCard', () => {
  const TEXT = '# Acceptance\n\n- IPC round-trip verified.\n';
  const SHA = sha256Hex(utf8Encode(TEXT));

  it('4 阶段 + attempt k / limit + R2 / R3；sandbox_artifact_read 预览「✓ 与存档一致」；越界产出标红；只读', async () => {
    const outputs: SandboxOutputView[] = [
      { relPath: 'docs/acceptance.md', changeKind: 'added', inScope: true, sha256: SHA, bytes: utf8Encode(TEXT).length, attempt: 2 },
      { relPath: 'src/main.rs', changeKind: 'modified', inScope: false, sha256: 'f'.repeat(64), bytes: 12, attempt: 2 },
      { relPath: 'docs/old.md', changeKind: 'deleted', inScope: true, sha256: null, bytes: null, attempt: 1 },
    ];
    const target = run({
      state: 'execution',
      taskCards: [card({ attempts: 2, execState: 'reviewing', outputs })],
      reviews: [
        review({ id: 'tf-r2', gate: 'r2', taskCardId: 'card-1', verdict: 'pass' }),
        review({
          id: 'tf-r3-1',
          gate: 'r3',
          round: 1,
          reviewerRole: 'claude',
          taskCardId: 'card-1',
          verdict: 'changes_requested',
          points: [{ severity: 'major', text: '缺少重载后的比对日志', ref: 'docs/acceptance.md' }],
        }),
      ],
    });
    fake.ipc.sandboxArtifactRead.mockImplementation(async (req: SandboxArtifactReadReq) =>
      req.relPath === 'docs/acceptance.md' ? artifact(req.relPath, TEXT, SHA) : artifact(req.relPath, 'fn main() {}', 'e'.repeat(64)),
    );
    render(<TaskFlowCard run={target} card={target.taskCards[0]} />);
    const el = document.querySelector('.task-flow-card') as HTMLElement;

    expect([...el.querySelectorAll('.tf-stage-label')].map((node) => node.textContent)).toEqual([
      '① 规划签发',
      '② 审查 R2 审阅',
      '③ 审阅结果',
      '④ 派发执行',
    ]);
    expect(el.querySelector('[data-stage="3"]')?.getAttribute('aria-current')).toBe('step');
    expect(within(el).getByTestId('card-attempts').textContent).toContain('attempt 2 / 2');
    expect(el.textContent).toContain('已核对通过。');
    expect(el.querySelector('.tf-review[data-gate="r3"] .sev-tag')?.textContent).toBe('major');

    const outside = el.querySelector('.tf-output[data-path="src/main.rs"]') as HTMLButtonElement;
    const inside = el.querySelector('.tf-output[data-path="docs/acceptance.md"]') as HTMLButtonElement;
    expect(outside.classList.contains('is-out-of-scope')).toBe(true);
    expect(outside.getAttribute('data-in-scope')).toBe('false');
    expect(outside.textContent).toContain('越界');
    expect(inside.classList.contains('is-out-of-scope')).toBe(false);
    expect(el.classList.contains('has-out-of-scope')).toBe(true);
    expect((el.querySelector('.tf-output[data-path="docs/old.md"]') as HTMLButtonElement).disabled).toBe(true);
    // 只读：没有任何人工流转按钮
    expect(el.textContent).toContain('沙箱归档 · 只读预览');
    for (const button of within(el).getAllByRole('button')) {
      expect(button.textContent ?? '').not.toMatch(/签发|退回|派发|重试|批准|流转|采纳|合入/);
    }

    fireEvent.click(inside);
    await waitFor(() => expect(within(el).getByTestId('sandbox-verify').textContent).toContain(ARCHIVE_VERIFY_TEXT.match));
    expect(ARCHIVE_VERIFY_TEXT.match).toBe('✓ 与存档一致');
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledWith({
      runId: RUN_ID,
      taskCardId: 'card-1',
      relPath: 'docs/acceptance.md',
      attempt: 2,
    });
    expect(within(el).getByTestId('sandbox-verify').getAttribute('data-verify')).toBe('ok');
    expect(el.querySelector('.tf-preview-text')?.textContent).toBe(TEXT);

    fireEvent.click(outside);
    await waitFor(() => expect(within(el).getByTestId('sandbox-verify').textContent).toContain(ARCHIVE_VERIFY_TEXT.mismatch));
    expect(within(el).getByTestId('sandbox-verify').getAttribute('data-verify')).toBe('err');
    fireEvent.click(within(el).getByRole('button', { name: '关闭预览' }));
    expect(within(el).queryByTestId('sandbox-verify')).toBeNull();
  });

  it('reviews the selected attempt and eligible target, then merges only after confirmation', async () => {
    const target = run({ state: 'completed' });
    useWorkspaceStore.setState({ activeProjectId: target.projectId, activeSessionId: target.sessionId });
    const item = card({ attempts: 3, outputs: [
      { relPath: 'outside.txt', changeKind: 'added', inScope: false, sha256: SHA, attempt: 3, bytes: 10 },
      { relPath: 'docs/new.md', changeKind: 'added', inScope: true, sha256: SHA, attempt: 2, bytes: 10 },
      { relPath: 'docs/current.md', changeKind: 'modified', inScope: true, sha256: SHA, attempt: 2, bytes: 10 },
      { relPath: 'docs/old.md', changeKind: 'deleted', inScope: true, sha256: null, attempt: 2, bytes: null },
    ] });
    fake.ipc.projectWorktreeList.mockResolvedValue([
      { id: 'wt-done', branch: 'arrangement/finished', discardedAt: null, runState: 'completed', path: 'D:\\worktrees\\finished' },
      { id: 'wt-active', branch: 'arrangement/active', discardedAt: null, runState: 'execution', path: 'D:\\worktrees\\active' },
      { id: 'wt-discarded', branch: 'arrangement/discarded', discardedAt: T0, runState: 'failed', path: 'D:\\worktrees\\discarded' },
    ]);
    const gate = { reason: 'sandbox_merge', digest: SHA };
    const forcedGate = { reason: 'out_of_scope_merge', digest: SHA };
    // 服务端只读预览：按执行次数返回（按路径排序的）文件、越界清单与确认凭据
    fake.ipc.sandboxMergePreview.mockImplementation(async ({ attempt }: { attempt: number }) => {
      const files = item.outputs.filter((output) => output.attempt === attempt).sort((a, b) => a.relPath.localeCompare(b.relPath));
      const outside = files.filter(({ inScope }) => !inScope).map(({ relPath }) => relPath);
      return {
        outputsDigest: SHA, targetState: SHA, targetHead: 'NON_GIT', files, outOfScopePaths: outside,
        nonOverridablePaths: [], alreadyApplied: null, confirm: outside.length > 0 ? forcedGate : gate,
      };
    });
    fake.ipc.sandboxMergeOutputs
      .mockRejectedValueOnce({ code: 'MERGE_CONFLICT', message: '不应在用户提示中显示 --confirm=true', retryable: false })
      .mockResolvedValueOnce({
        mergedFiles: ['docs/new.md', 'docs/current.md', 'docs/old.md'], targetPath: 'D:\\worktrees\\finished', commitSha: null,
        mergeId: '0193a5b2-7c41-7d10-9e2f-4a6b8c0d1e2f', replayed: false, forcedOutOfScope: [],
      });
    const { container } = render(<TaskFlowCard run={target} card={item} />);
    const trigger = screen.getByRole('button', { name: '审阅并合入到项目…' });
    const confirmIn = (el: HTMLElement) => within(el).getByRole('button', { name: '确认合入沙箱产出' }) as HTMLButtonElement;
    fireEvent.click(trigger);
    let dialog = await screen.findByRole('alertdialog', { name: /合入沙箱产出/ });
    expect(confirmIn(dialog).disabled).toBe(true);
    // 默认最新一次执行含越界文件：逐项确认前不可提交
    await within(dialog).findByRole('checkbox', { name: 'outside.txt' });
    const scope = expect.objectContaining({ current: expect.any(Function), invalidate: expect.any(Function), onInvalidate: expect.any(Function) });
    expect(fake.ipc.sandboxMergePreview).toHaveBeenLastCalledWith({ runId: target.id, taskCardId: item.id, attempt: 3 }, scope);
    expect(confirmIn(dialog).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(fake.ipc.sandboxMergeOutputs).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    dialog = await screen.findByRole('alertdialog', { name: /合入沙箱产出/ });
    await within(dialog).findByRole('option', { name: 'arrangement/finished' });
    expect(fake.ipc.projectWorktreeList).toHaveBeenLastCalledWith({ projectId: PROJECT.id });
    expect(within(dialog).queryByRole('option', { name: /arrangement\/(active|discarded)/ })).toBeNull();
    fireEvent.change(within(dialog).getByRole('combobox', { name: '执行次数' }), { target: { value: '2' } });
    fireEvent.change(within(dialog).getByRole('combobox', { name: '合入目标' }), { target: { value: 'wt-done' } });
    await waitFor(() => expect(confirmIn(dialog).disabled).toBe(false));
    expect(fake.ipc.sandboxMergePreview).toHaveBeenLastCalledWith({ runId: target.id, taskCardId: item.id, attempt: 2, targetWorktreeId: 'wt-done' }, scope);
    expect(within(dialog).getByRole('list', { name: '待合入文件' }).textContent).toMatch(/修改.*新增.*删除/);
    expect(dialog.textContent).toContain('不会自动提交 Git commit');
    expect(fake.ipc.sandboxMergeOutputs).not.toHaveBeenCalled();
    fireEvent.click(confirmIn(dialog));
    await within(dialog).findByText('MERGE_CONFLICT');
    expect(container.innerHTML).not.toMatch(/--confirm/i);
    expect(fake.ipc.sandboxMergeOutputs).toHaveBeenCalledExactlyOnceWith({
      runId: target.id, taskCardId: item.id, attempt: 2, targetWorktreeId: 'wt-done',
      expectedOutputsDigest: SHA, expectedTargetHead: 'NON_GIT', expectedTargetState: SHA,
      idempotencyKey: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      confirm: gate, approvedOutOfScopePaths: [], allowRemerge: false,
    });
    const [[firstTry]] = fake.ipc.sandboxMergeOutputs.mock.calls;
    // 合入冲突属可重试失败：同一幂等键重试
    fireEvent.click(within(dialog).getByRole('button', { name: '重试合入沙箱产出' }));
    await screen.findByText('已合入 3 个文件');
    expect(fake.ipc.sandboxMergeOutputs).toHaveBeenCalledTimes(2);
    expect(fake.ipc.sandboxMergeOutputs).toHaveBeenLastCalledWith(firstTry);
    expect(screen.getByRole('list', { name: '已合入文件' }).textContent).toContain('docs/old.md');
  });
});

/* ───────────────────────── AgentSpanCard ───────────────────────── */

describe('AgentSpanCard · 历史过程事件与 step 徽标', () => {
  const toggleName = /过程事件 \+ 原始 stream-json/;

  it('编排步骤显示 step 徽标（R3 · TC-01 · 2/2）；M1 span 无徽标且 usage 三态为「未记录」', () => {
    const r3 = orchSpan('sp-r3', 'claude', 'r3_review', RUN_ID, {}, { round: 2, taskCardKey: 'TC-01' });
    const { rerender } = render(<AgentSpanCard span={r3} fallbackReply={null} refs={[]} project={PROJECT} />);
    expect(screen.getByTestId('step-badge').textContent).toBe('R3 · TC-01 · 第 2 轮');
    act(() => {
      seedRuns(run({ taskCards: [card()] }));
    });
    expect(screen.getByTestId('step-badge').textContent).toBe('R3 · TC-01 · 2/2');

    rerender(<AgentSpanCard span={span()} fallbackReply={null} refs={[]} project={PROJECT} />);
    expect(screen.queryByTestId('step-badge')).toBeNull();
    expect(screen.getByTestId('span-usage').textContent).toBe('Token 未记录');
    expect(screen.getByTestId('span-usage').getAttribute('data-usage')).toBe('not_recorded');
  });

  it('展开面板才经 span_tool_events 回读终态 span 的历史过程事件；usage 真实值（含 0）与「未上报」', async () => {
    const done = span({
      id: 'sp-hist',
      parserCaps: CAPS_ALL,
      usage: { tokensIn: 0, tokensOut: 7, tokensCached: null, sourceSeq: 9, occurredAt: T0 + 9 },
    });
    seedChat([done]);
    fake.ipc.spanToolEvents.mockImplementation(async () =>
      page([
        toolEvent(0, 'sp-hist', 'file', 'read_file', 'src/main.rs'),
        toolEvent(1, 'sp-hist', 'tool', 'shell', 'rg --files'),
        toolEvent(2, 'sp-hist', 'mcp', 'mcp.search', null),
      ]),
    );
    render(<AgentSpanCard span={done} fallbackReply={null} refs={[]} project={PROJECT} />);
    expect(screen.getByTestId('span-usage').textContent).toBe('Token 0 / 7');
    expect(screen.getByTestId('span-usage').getAttribute('data-usage')).toBe('recorded');
    expect(fake.ipc.spanToolEvents).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: toggleName }));
    await waitFor(() =>
      expect(fake.ipc.spanToolEvents).toHaveBeenCalledWith({ spanId: 'sp-hist', limit: TOOL_EVENTS_PAGE_LIMIT }),
    );
    const region = screen.getByRole('region', { name: '过程事件' });
    await waitFor(() => expect(within(region).getAllByRole('listitem')).toHaveLength(3));
    expect(within(region).getByText('read_file')).toBeTruthy();
    expect(region.getAttribute('data-source')).toBe('archive');
    expect(within(region).getByTestId('tool-event-count').textContent).toBe('3');
    // 回读事件中的文件目标同样生成「工具产物」芯片
    expect(screen.getByRole('button', { name: '在右侧预览 src/main.rs' })).toBeTruthy();

    cleanup();
    const unreported = span({ id: 'sp-unreported', parserCaps: CAPS_ALL, usage: null });
    render(<AgentSpanCard span={unreported} fallbackReply={null} refs={[]} project={PROJECT} />);
    expect(screen.getByTestId('span-usage').textContent).toBe('Token 未上报');
    expect(screen.getByTestId('span-usage').getAttribute('data-usage')).toBe('not_reported');
  });

  it('历史过程事件 > 200 条时用 @tanstack/react-virtual 定高虚拟化（FA-09：DOM 行 < 200）', async () => {
    const big = span({ id: 'sp-big' });
    seedChat([big]);
    fake.ipc.spanToolEvents.mockImplementation(async () =>
      page(Array.from({ length: 250 }, (_, index) => toolEvent(index, 'sp-big', 'tool', `tool_${index}`, null))),
    );
    render(<AgentSpanCard span={big} fallbackReply={null} refs={[]} project={PROJECT} />);
    fireEvent.click(screen.getByRole('button', { name: toggleName }));
    const viewport = await screen.findByTestId('tool-events-virtual');
    expect(screen.getByTestId('tool-event-count').textContent).toBe('250');
    expect((viewport.firstElementChild as HTMLElement).style.height).toBe(`${250 * TOOL_EVENT_ROW_HEIGHT}px`);
    await waitFor(() => expect(viewport.querySelectorAll('.te-item').length).toBeGreaterThan(0));
    expect(viewport.querySelectorAll('.te-item').length).toBeLessThan(200);
  });
});
