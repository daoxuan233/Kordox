/**
 * M2-FE-05 TopologyCanvas 完整版测试（m2-plan §3.5 · §5.4 M2-FE-05 DoD）。
 *
 * 覆盖：
 * - 画板骨架：SVG viewBox 990×676、SESSION DOMAIN / PLANNING PHASE 区域、6 个参数舱模块卡 × 四向端口、7 条贝塞尔连线
 *   （端点 = 端口圆心）；参数舱 = run.route（无 run 时 = aliases.roles.*.default + routePins）；运行中节点 running 描边。
 * - 原地门禁：R1 / R2 gate-pill 与 GUARD 内 R3 开关（role=switch）↔ useReviewStore ↔ Composer D4 弹层（真实
 *   ReviewPopover，与 FE-03 共用同一 review store 夹具）同一次提交内双向同步；总闸关闭时点击分项先唤醒总闸。
 * - 静止优先：空闲 / 终态 / 回放静态帧无 .active-flow、无 .pulse、getAnimations() 为空；canvas.css 唯一动画是流光，
 *   reduced-motion 下关闭；画布源码零颜色字面量、不 import ../board/**。
 * - 回放：帧只来自 run.steps 的真实时间戳，不产生 DB 之外的步骤或时刻。
 * - 控制岛：恢复 Auto 托管（settings_update{ routeMode: 'auto', routePins: {} }）、定位待决策、适应画布。
 * - 节点配置抽屉（registerDrawerPanel('node')）：alias · display、pending 档置灰并说明原因、只列同厂商节点
 *   （工具在本机被放置规则锁定时不含本机节点，锁定说明取 nodeConfigModel.localLockNote）、离线置灰、
 *   aliases_preview、保存为 routePins（routeMode = manual）。
 * - 中立传输口径（V1.2）：Claude 模块卡状态胶囊 = 远端算力池胶囊 remotePillId('claude')（'claude@remote'）；
 *   位置 / 节点运行方式只呈现 transportKindLabel 的中立传输方式（如 SSH），不出现任何传输插件或设备名。
 * - 带风险通过（M0-F03 · F03 R1 m7）：实时跟随时派发模块摘要取 taskCardDigest，任务卡 riskFlags 非空时卡头渲染
 *   TaskFlowCard · RiskPassBadge 且模块卡 data-risk-pass="true"；回放静态帧与蓝图不渲染。
 * - 别名级放置判定（M1-F04-A）：同一可执行工具下按 (provider, executable, cliModel, deviceId) 求值，只锁被放置规则命中的
 *   别名、其余合法别名照常可选；以后端预检为准——离线预估与后端结论不一致时以后端覆盖界面状态（选项 / 锁定说明 / 节点回落），
 *   显示覆盖提示（placementOverrideNote）并经 reportPlacementOverride 计数上报一次。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（不引用开发态 mock 目录，G0）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { lazy } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearUiExtensionsForTest, registerUiExtension } from '../../../kernel/extensions';
import type { WorkflowDrawerSectionContext } from '../../../kernel/slotContexts';
import { resetKernelModulesStore, useKernelModulesStore } from '../../../state/kernelModules';
import {
  LIMITS,
  defaultReviewConfig,
  type AliasEffortView,
  type AliasSnapshot,
  type AliasView,
  type AliasesPreviewReq,
  type CliStatus,
  type CommandPreview,
  type DecisionView,
  type NodeStatus,
  type OrchestrationRunView,
  type PlacementRule,
  type PreflightIssue,
  type PreflightReport,
  type PreflightReq,
  type RouteEntryView,
  type Settings,
  type StepView,
  type TaskCardView,
} from '../../../ipc/types';
import { resetAliasesStore, useAliasesStore } from '../../../state/aliases';
import { remotePillId, resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { getDrawerPanel } from '../../../state/drawerRegistry';
import { POLICY_DENIED_REASON, transportKindLabel } from '../../../state/nodes';
import { resetOrchestrationStore, useOrchestrationStore } from '../../../state/orchestration';
import { readPlacementOverrides, resetPlacementOverrides } from '../../../state/placementOverrides';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { resetReviewStore, useReviewStore } from '../../../state/review';
import { useToastStore } from '../../../state/toast';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { RISK_PASS_LABEL } from '../../chat/orchMeta';
import { ReviewPopover } from '../../composer/ReviewPopover';
import { resetOrchComposerStore, useOrchComposerStore } from '../../composer/orchComposerStore';
import { DrawerSlot } from '../../layout/DrawerSlot';
import { NODE_SPECS, buildReplayFrames, sortSteps, taskCardDigest } from '../canvasModel';
import { NODE_DRAWER_PANEL, resetCanvasStore, useCanvasStore } from '../canvasStore';
import { NodeConfigDrawer } from '../NodeConfigDrawer';
import {
  PENDING_EFFORT_REASON,
  aliasChoices,
  aliasPlacement,
  findRoleView,
  judgePlacement,
  localLockNote,
  localLockOf,
  localPlacementOf,
  placementKey,
  placementOverrideNote,
  vendorNodes,
} from '../nodeConfigModel';
import { TopologyCanvas } from '../TopologyCanvas';

const fake = vi.hoisted(() => ({
  ipc: {
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
    aliasesSnapshot: vi.fn(),
    aliasesPreview: vi.fn(),
    settingsUpdate: vi.fn(),
    orchGet: vi.fn(),
    preflightCheck: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

/* ───────────────────────── 夹具 ───────────────────────── */

const T = Date.UTC(2026, 10, 29, 2, 0, 0);
const SESSION_ID = 's-1';

/** 中立的设备 / 传输样本（与 src/ipc/mock/fixtures.ts 同口径）：本机节点、两台远端节点与缺省远端传输。 */
const LOCAL_NODE = 'local';
const REMOTE_A = 'remote-mac-a';
const REMOTE_B = 'remote-mac-b';
const TRANSPORT = 'ssh';
/** 远端节点的位置文本：节点展示名 · 中立的传输方式（transportKindLabel，不出现传输插件名）。 */
const REMOTE_A_LOCATION = `${REMOTE_A} · ${transportKindLabel(TRANSPORT)}`;
const LOCAL_LOCATION = 'Local · 原生 CLI';

function effort(level: AliasEffortView['effort'], verified: AliasEffortView['verified'], cliModel: string | null = null): AliasEffortView {
  return { effort: level, cliModel, verified, verifiedAt: null, verifiedVia: verified === 'live' ? REMOTE_A : null };
}

function alias(id: string, display: string, provider: string, executable: string, efforts: AliasEffortView[]): AliasView {
  return { id, display, provider, executable, enabled: true, cliModel: `${id}-cli`, efforts, notes: null };
}

/**
 * 别名快照：claude 角色的 nodes 被刻意「伪造」加入本机节点（且该节点声称支持 anthropic），而 claude 工具在本机被
 * 安全策略锁定（localEnabled = false · 策略锁定原因），用来证明本机放置锁定的过滤与锁定说明（localLockNote）。
 * V1.2：远端节点能承载哪些工具只由节点的 agents 声明（ExecutableView / NodeConfigView 不再携带远端映射字段）。
 */
const SNAPSHOT: AliasSnapshot = {
  schemaVersion: '2.0',
  revision: 'rev-canvas-test',
  sourcePath: 'config/model-aliases.json',
  sourceSha256: 'b'.repeat(64),
  loadedAt: T,
  issues: [],
  policies: { envStripPatterns: [], envStripNames: [] },
  limits: {
    maxPromptBytes: LIMITS.maxPromptBytes,
    defaultTimeoutSec: 1920,
    historyMaxTurns: LIMITS.historyMaxTurns,
    historyMaxBytes: LIMITS.historyMaxBytes,
  },
  roles: [
    {
      id: 'controller',
      display: '中控',
      providers: ['google'],
      aliases: ['hydrogen'],
      efforts: ['low'],
      nodes: [LOCAL_NODE],
      default: { alias: 'hydrogen', effort: 'low', node: LOCAL_NODE },
      available: true,
      unavailableReason: null,
    },
    {
      id: 'claude',
      display: 'Claude',
      providers: ['anthropic'],
      aliases: ['opus', 'fable'],
      efforts: ['high', 'xhigh', 'max'],
      nodes: [REMOTE_A, REMOTE_B, LOCAL_NODE],
      default: { alias: 'opus', effort: 'xhigh', node: REMOTE_A },
      available: true,
      unavailableReason: null,
    },
    {
      id: 'gemini',
      display: 'Gemini',
      providers: ['google'],
      aliases: ['carbon', 'neon'],
      efforts: ['high', 'xhigh'],
      nodes: [LOCAL_NODE],
      default: { alias: 'carbon', effort: 'high', node: LOCAL_NODE },
      available: true,
      unavailableReason: null,
    },
    {
      id: 'codex',
      display: 'Codex',
      providers: ['openai'],
      aliases: ['sol'],
      efforts: ['high', 'xhigh'],
      nodes: [LOCAL_NODE],
      default: { alias: 'sol', effort: 'high', node: LOCAL_NODE },
      available: true,
      unavailableReason: null,
    },
  ],
  aliases: [
    alias('hydrogen', 'Hydrogen', 'google', 'agy', [effort('low', 'live')]),
    alias('opus', 'Opus 5.5', 'anthropic', 'claude', [effort('high', 'live'), effort('xhigh', 'live'), effort('max', 'pending')]),
    alias('fable', 'Fable 4', 'anthropic', 'claude', [effort('high', 'listed')]),
    alias('carbon', 'Carbon', 'google', 'agy', [effort('high', 'live'), effort('xhigh', 'live')]),
    alias('neon', 'Gemini 4 Neon', 'google', 'agy', [effort('high', 'live'), effort('xhigh', 'live')]),
    alias('sol', 'GPT6.2-sol', 'openai', 'codex', [effort('high', 'live'), effort('xhigh', 'live')]),
  ],
  executables: [
    { id: 'agy', display: 'agy', enabled: true, localEnabled: true, localDisabledReason: null, supportsProviders: ['google'] },
    { id: 'codex', display: 'Codex CLI', enabled: true, localEnabled: true, localDisabledReason: null, supportsProviders: ['openai'] },
    {
      id: 'claude',
      display: 'Claude Code',
      enabled: true,
      localEnabled: false,
      localDisabledReason: POLICY_DENIED_REASON,
      supportsProviders: ['anthropic'],
    },
  ],
  runners: [
    { id: 'local', display: 'LocalCliRunner', enabled: true },
    { id: TRANSPORT, display: 'SSH 远端传输', enabled: true },
  ],
  nodes: [
    { id: LOCAL_NODE, display: 'Local', runner: 'local', enabled: true, providers: ['google', 'openai', 'anthropic'], agents: ['agy', 'codex'] },
    { id: REMOTE_A, display: REMOTE_A, runner: TRANSPORT, enabled: true, providers: ['anthropic'], agents: ['claude'] },
    { id: REMOTE_B, display: REMOTE_B, runner: TRANSPORT, enabled: true, providers: ['anthropic'], agents: ['claude'] },
  ],
};

function cliRow(executable: string): CliStatus {
  return {
    executable,
    display: executable,
    resolvedPath: `D:\\bin\\${executable}.exe`,
    programKind: 'exe',
    version: `${executable} 1.0`,
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: T,
    detail: null,
    localEnabled: true,
    disabledReason: null,
  };
}

function nodeRow(id: string, runner: NodeStatus['runner'], online: boolean | null, providers: string[]): NodeStatus {
  return {
    id,
    display: id === LOCAL_NODE ? 'Local' : id,
    runner,
    enabled: true,
    online,
    agents: runner === 'local' ? ['agy', 'codex'] : ['claude'],
    providers,
    runningSpans: 0,
    lastProbeAt: T,
    detail: online === false ? '远端心跳超时' : null,
  };
}

const NODES: NodeStatus[] = [
  nodeRow(LOCAL_NODE, 'local', true, ['google', 'openai']),
  nodeRow(REMOTE_A, TRANSPORT, true, ['anthropic']),
  nodeRow(REMOTE_B, TRANSPORT, false, ['anthropic']),
];

const BASE_SETTINGS: Settings = {
  theme: 'dark',
  sidebarCollapsed: false,
  drawerWidth: 400,
  debugDirectTarget: false,
  review: defaultReviewConfig(),
  routeMode: 'auto',
  routePins: {},
};

const CODEX_ADJUSTMENT = 'sol·max 未实测（MODEL_UNVERIFIED），已回落 sol·xhigh';

/** run.route 刻意与角色默认值不同：证明参数舱取的是 run.route 而不是 defaults。 */
const ROUTE: RouteEntryView[] = [
  { slot: null, seat: null, adjustments: [], role: 'controller', alias: 'hydrogen', effort: 'low', node: LOCAL_NODE, runner: 'local', source: 'default', adjustment: null },
  { slot: null, seat: null, adjustments: [], role: 'claude', alias: 'fable', effort: 'high', node: REMOTE_A, runner: TRANSPORT, source: 'pin', adjustment: null },
  { slot: null, seat: null, adjustments: [], role: 'gemini', alias: 'neon', effort: 'xhigh', node: LOCAL_NODE, runner: 'local', source: 'tier', adjustment: null },
  { slot: null, seat: null, adjustments: [], role: 'codex', alias: 'sol', effort: 'xhigh', node: LOCAL_NODE, runner: 'local', source: 'tier', adjustment: CODEX_ADJUSTMENT },
];

interface StepSeed {
  kind: StepView['kind'];
  phase: StepView['phase'];
  role: StepView['role'];
  state: StepView['state'];
  created: number;
  started?: number;
  ended?: number;
  round?: number;
}

function makeStep(seq: number, seed: StepSeed): StepView {
  return {
    id: `step-${seq}`,
    seq,
    phase: seed.phase,
    kind: seed.kind,
    role: seed.role,
    round: seed.round ?? 1,
    attempt: 1,
    taskCardId: null,
    subjectStepId: null,
    spanId: `sp-${seq}`,
    state: seed.state,
    outputSummary: null,
    outputError: null,
    createdAt: T + seed.created,
    startedAt: seed.started === undefined ? null : T + seed.started,
    endedAt: seed.ended === undefined ? null : T + seed.ended,
  };
}

const COMPLETED_STEPS: StepView[] = [
  makeStep(1, { kind: 'proposal', phase: 'planning', role: 'claude', state: 'done', created: 100, started: 500, ended: 4300 }),
  makeStep(2, { kind: 'proposal', phase: 'planning', role: 'gemini', state: 'done', created: 100, started: 520, ended: 4100 }),
  makeStep(3, { kind: 'r1_review', phase: 'planning', role: 'gemini', state: 'done', created: 4400, started: 4900, ended: 8000 }),
  makeStep(4, { kind: 'synthesis', phase: 'planning', role: 'claude', state: 'done', created: 9000, started: 9400, ended: 13000 }),
  makeStep(5, { kind: 'r2_review', phase: 'assign_tasks', role: 'gemini', state: 'done', created: 13600, started: 14000, ended: 17000 }),
  makeStep(6, { kind: 'execution', phase: 'execution', role: 'codex', state: 'done', created: 18000, started: 18400, ended: 21000 }),
  makeStep(7, { kind: 'r3_review', phase: 'execution', role: 'claude', state: 'done', created: 22400, started: 22800, ended: 26000 }),
  makeStep(8, { kind: 'summary', phase: 'reporting', role: 'controller', state: 'done', created: 27500, started: 27600, ended: 29000 }),
];

/** 在跑：Codex 沙箱执行中（其余步骤已完成）。 */
const LIVE_STEPS: StepView[] = [...COMPLETED_STEPS.slice(0, 5), { ...COMPLETED_STEPS[5], state: 'running', endedAt: null }];

function makeRun(patch: Partial<OrchestrationRunView> = {}): OrchestrationRunView {
  return {
    id: 'run-live',
    sessionId: SESSION_ID,
    turnId: 't-live',
    projectId: 'p-1',
    state: 'execution',
    resumeState: null,
    mode: 'auto',
    execution: 'plan_only',
    writeIsolation: 'write_lock',
    triage: { level: 'L3', scoreX10: 86, reasons: ['跨模块改动'], band: 'clear', llmReviewed: false, llmSpanId: null },
    route: ROUTE,
    routeAdjustments: [],
    smdp: null,
    review: defaultReviewConfig(),
    aliasesRevision: SNAPSHOT.revision,
    steps: LIVE_STEPS,
    taskCards: [],
    reviews: [],
    decisions: [],
    summarySpanId: null,
    replanCount: 0,
    queuedDecisionCount: 0,
    createdAt: T,
    updatedAt: T + 18400,
    endedAt: null,
    errorCode: null,
    errorMessage: null,
    rev: 7,
    ...patch,
  };
}

function completedRun(): OrchestrationRunView {
  return makeRun({
    id: 'run-done',
    turnId: 't-done',
    state: 'completed',
    steps: COMPLETED_STEPS,
    summarySpanId: 'sp-8',
    updatedAt: T + 29000,
    endedAt: T + 29000,
    rev: 9,
  });
}

/** 任务卡夹具（只用于派发模块的摘要与「带风险通过」状态；riskFlags 缺省 = 未带风险）。 */
function taskCard(id: string, patch: Partial<TaskCardView> = {}): TaskCardView {
  return {
    id,
    cardKey: `TC-${id}`,
    seq: 1,
    revision: 1,
    title: `任务卡 ${id}`,
    goal: '实现流式导出',
    writeScope: ['src/export.rs'],
    acceptance: ['单测通过'],
    dependsOn: [],
    effortHint: null,
    stage: 'dispatched',
    r2Result: 'passed',
    r2Note: null,
    execState: 'passed',
    attempts: 1,
    r3Limit: 2,
    r3ExtraRounds: 0,
    outputs: [],
    updatedAt: T + 18000,
    rev: 1,
    ...patch,
  };
}

function seedRun(run: OrchestrationRunView): void {
  useOrchestrationStore.setState({ runs: { [run.id]: run }, byTurn: { [run.turnId]: run.id } });
}

function seedSnapshot(): void {
  useAliasesStore.setState({ status: 'ready', snapshot: SNAPSHOT, error: null });
}

function commandPreview(req: AliasesPreviewReq): CommandPreview {
  return {
    program: 'node',
    resolvedPath: 'C:\\tools\\node.exe',
    args: ['transport.mjs', 'tasks', 'create', '--agent', req.role, '--model', String(req.alias), '--effort', String(req.effort),
      '--node', String(req.node), '--prompt-file', '<promptFile>'],
    promptDelivery: 'file',
    envRemoved: ['ANTHROPIC_API_KEY'],
    envSetKeys: [],
    warnings: [],
  };
}

function board(): HTMLElement {
  return screen.getByRole('group', { name: '编排拓扑 · 6 个参数舱模块' });
}

function nodeEl(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.dag-board [data-node="${id}"]`);
  if (!el) throw new Error(`模块卡 ${id} 未渲染`);
  return el;
}

function field(scope: HTMLElement, name: string): string | null {
  return scope.querySelector(`[data-field="${name}"]`)?.textContent ?? null;
}

function edge(id: string): SVGPathElement {
  const el = document.querySelector<SVGPathElement>(`.dag-edges path[data-edge="${id}"]`);
  if (!el) throw new Error(`连线 ${id} 未渲染`);
  return el;
}

function edgeClasses(id: string): string[] {
  return (edge(id).getAttribute('class') ?? '').split(/\s+/);
}

function gate(id: 'r1' | 'r2' | 'r3'): HTMLButtonElement {
  const el = board().querySelector<HTMLButtonElement>(`[role="switch"][data-gate="${id}"]`);
  if (!el) throw new Error(`门禁 ${id} 未渲染`);
  return el;
}

function choiceValues(name: string): Array<{ value: string | null; disabled: boolean; text: string }> {
  return Array.from(document.querySelectorAll<HTMLButtonElement>(`[data-choice="${name}"] button`)).map((button) => ({
    value: button.getAttribute('data-value'),
    disabled: button.disabled,
    text: button.textContent ?? '',
  }));
}

function animatedElements(): Element[] {
  return Array.from(document.querySelectorAll('.active-flow, .pulse'));
}

function runningAnimations(): readonly unknown[] {
  return typeof document.getAnimations === 'function' ? document.getAnimations() : [];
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
  useToastStore.getState().clear();
  useWorkspaceStore.setState({ activeSessionId: SESSION_ID });
  useCliStatusStore.setState({
    status: 'ready',
    cli: [cliRow('agy'), cliRow('codex'), cliRow(TRANSPORT)],
    nodes: NODES,
    cliError: null,
    nodesError: null,
  });
  fake.ipc.aliasesSnapshot.mockImplementation(async () => SNAPSHOT);
  fake.ipc.aliasesPreview.mockImplementation(async (req: AliasesPreviewReq) => commandPreview(req));
  fake.ipc.settingsUpdate.mockImplementation(async (patch: Partial<Settings>) => ({ ...BASE_SETTINGS, ...patch }));
  // 缺省：后端无法核对放置（抽屉沿用离线预估）；别名级放置用例按需改写
  fake.ipc.preflightCheck.mockImplementation(async () => {
    throw { code: 'NOT_IMPLEMENTED', message: 'preflight_check 尚未实现', retryable: false };
  });
  resetPlacementOverrides();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetReviewStore();
  resetOrchComposerStore();
  resetCanvasStore();
  resetOrchestrationStore();
  document.documentElement.removeAttribute('data-theme');
});

/* ───────────────────────── 画板骨架与参数舱 ───────────────────────── */

describe('M2 画布 · DAG 骨架与参数舱', () => {
  it('viewBox 990×676、区域标签、6 个模块卡 × 四向端口、7 条贝塞尔连线（端点 = 端口圆心）', () => {
    seedSnapshot();
    seedRun(makeRun());
    render(<TopologyCanvas />);

    const svg = document.querySelector('svg.dag-edges');
    expect(svg?.getAttribute('viewBox')).toBe('0 0 990 676');
    const tags = Array.from(document.querySelectorAll('.dag-zone-tag')).map((el) => el.textContent ?? '');
    expect(tags.some((text) => text.startsWith('SESSION DOMAIN'))).toBe(true);
    expect(tags.some((text) => text.startsWith('PLANNING PHASE'))).toBe(true);

    const nodes = Array.from(board().querySelectorAll<HTMLElement>('.dag-node'));
    expect(nodes.map((el) => el.getAttribute('data-node'))).toEqual(['controller', 'claude', 'gemini', 'assign', 'codex', 'guard']);
    const modIds = nodes.map((el) => el.querySelector('.node-mod-id')?.textContent ?? '');
    // V1.1 M0：抬头栏为「角色 · 职责」标签，不再显示 MOD-00 / BRIDGE / GUARD 等内部代号
    expect(modIds.map((text) => text.split(' · ')[0])).toEqual(['中控', '主控', '协同', '派发', '执行', '护栏']);
    expect(modIds.join('|')).not.toMatch(/MOD-|BRIDGE|GUARD|DISPATCHER/);
    for (const el of nodes) {
      const ports = Array.from(el.querySelectorAll(':scope > .port')).map((port) =>
        ['top', 'right', 'bottom', 'left'].find((side) => port.classList.contains(side)),
      );
      expect(ports).toEqual(['top', 'right', 'bottom', 'left']);
    }

    const edges = Array.from(document.querySelectorAll('.dag-edges path[data-edge]'));
    expect(edges.map((el) => el.getAttribute('data-edge'))).toEqual(['invoke', 'r1', 'assign', 'r2', 'codex', 'r3', 'notify']);
    for (const el of edges) {
      expect(el.getAttribute('class')).toContain(`edge-${el.getAttribute('data-edge')}`);
      expect(el.getAttribute('d')).toMatch(/^M [\d.]+ [\d.]+ C /);
    }
    // invoke：中控 bottom 端口 (495, 140) → Claude top 端口 (232, 220)；r1：Claude right (404, 302) → Gemini left (588, 302)
    expect(edge('invoke').getAttribute('d')).toMatch(/^M 495 140 C .*, 232 220$/);
    expect(edge('r1').getAttribute('d')).toMatch(/^M 404 302 C .*, 588 302$/);
  });

  it('参数舱严格等于 run.route；运行中节点 running 描边，状态胶囊取自 run.steps，活跃边端口点亮', () => {
    seedSnapshot();
    seedRun(makeRun());
    render(<TopologyCanvas />);

    const controller = nodeEl('controller');
    expect([field(controller, 'alias'), field(controller, 'effort'), field(controller, 'runner')]).toEqual([
      'hydrogen',
      'low',
      'LocalCliRunner',
    ]);
    const claude = nodeEl('claude');
    expect([field(claude, 'alias'), field(claude, 'effort'), field(claude, 'mode')]).toEqual(['fable', 'high', '手动锁定']);
    // 远端位置只呈现中立的传输方式（transportKindLabel：ssh → SSH），不出现传输插件名
    expect(REMOTE_A_LOCATION).toBe('remote-mac-a · SSH');
    expect(field(claude, 'location')).toBe(REMOTE_A_LOCATION);
    const gemini = nodeEl('gemini');
    expect([field(gemini, 'alias'), field(gemini, 'effort'), field(gemini, 'mode')]).toEqual(['neon', 'xhigh', 'Auto 托管']);
    expect(field(gemini, 'location')).toBe(LOCAL_LOCATION);
    const codex = nodeEl('codex');
    expect([field(codex, 'alias'), field(codex, 'effort'), field(codex, 'mode')]).toEqual(['sol', 'xhigh', 'Auto 托管']);
    expect(field(codex, 'adjustment')).toBe(CODEX_ADJUSTMENT);
    expect(claude.querySelector('[data-field="alias"]')?.getAttribute('title')).toBe('fable · Fable 4');

    // 运行态：只有 Codex 在跑
    expect(codex.classList.contains('running')).toBe(true);
    for (const id of ['controller', 'claude', 'gemini', 'assign', 'guard']) {
      expect(nodeEl(id).classList.contains('running')).toBe(false);
    }
    expect(codex.querySelector('[data-node-state="codex"]')?.textContent).toBe('沙箱执行 · 在跑');
    expect(gemini.querySelector('[data-node-state="gemini"]')?.textContent).toBe('R2 审阅 第 1 轮 · 已完成');
    expect(nodeEl('guard').querySelector('[data-node-state="guard"]')?.textContent).toBe('0 / 2 轮');
    const stepIds = new Set(LIVE_STEPS.map((step) => step.id));
    for (const el of Array.from(document.querySelectorAll('[data-step-id]'))) {
      expect(stepIds.has(el.getAttribute('data-step-id') ?? '')).toBe(true);
    }

    // 活跃边（assign → codex）：流光 + 两端端口点亮；其余边无流光
    expect(edgeClasses('codex')).toEqual(expect.arrayContaining(['is-active', 'active-flow']));
    expect(animatedElements()).toEqual([edge('codex')]);
    expect(codex.querySelector('.port.top')?.classList.contains('is-live')).toBe(true);
    expect(nodeEl('assign').querySelector('.port.bottom')?.classList.contains('is-live')).toBe(true);
    expect(edgeClasses('invoke')).toContain('is-done');
  });

  it('无 run：直接渲染 mode="blueprint" 的 6 节点画板；参数舱 = roles.*.default 叠加 routePins；R1/R2/R3 可切换；「配置」打开节点抽屉', () => {
    seedSnapshot();
    useOrchComposerStore.setState({
      routeMode: 'manual',
      routePins: { claude: { alias: null, effort: 'high', node: null } },
    });
    render(<TopologyCanvas />);

    expect(document.querySelector('[data-canvas-mode="blueprint"] [data-scene="canvas-idle"]')).not.toBeNull();
    expect(screen.getByRole('region', { name: '编排画布 · 蓝图' })).toBeTruthy();
    expect(board().getAttribute('data-mode')).toBe('blueprint');
    expect(board().getAttribute('data-live')).toBe('false');
    expect(Array.from(board().querySelectorAll('.dag-node')).map((el) => el.getAttribute('data-node'))).toEqual([
      'controller',
      'claude',
      'gemini',
      'assign',
      'codex',
      'guard',
    ]);
    expect(within(board()).getAllByRole('switch').map((el) => el.getAttribute('data-gate')).sort()).toEqual(['r1', 'r2', 'r3']);
    // 蓝图没有回放控制岛，也没有任何 run 步骤
    expect(screen.queryByRole('group', { name: '画布控制岛' })).toBeNull();
    expect(document.querySelectorAll('[data-step-id]')).toHaveLength(0);

    const claude = nodeEl('claude');
    expect([field(claude, 'alias'), field(claude, 'effort'), field(claude, 'mode')]).toEqual(['opus', 'high', '手动锁定']);
    expect(field(claude, 'location')).toBe(REMOTE_A_LOCATION);
    // Claude 模块卡状态胶囊 = 远端算力池胶囊（`<工具>@remote`，不绑定传输或节点 ID）：两台远端节点中只有 A 在线
    expect(remotePillId('claude')).toBe('claude@remote');
    expect(NODE_SPECS.claude.pill).toBe(remotePillId('claude'));
    expect(claude.querySelector('[data-node-state="claude"]')?.textContent).toBe(`${REMOTE_A} 可用`);
    const gemini = nodeEl('gemini');
    expect([field(gemini, 'alias'), field(gemini, 'effort'), field(gemini, 'mode')]).toEqual(['carbon', 'high', '角色默认']);
    expect(field(gemini, 'location')).toBe(LOCAL_LOCATION);
    const controller = nodeEl('controller');
    expect([field(controller, 'alias'), field(controller, 'effort'), field(controller, 'runner')]).toEqual([
      'hydrogen',
      'low',
      'LocalCliRunner',
    ]);
    expect(Array.from(claude.querySelectorAll(':scope > .port'))).toHaveLength(4);

    // 切回 Auto：未锁定角色显示 Auto 托管，被锁定的角色仍为手动锁定
    act(() => useOrchComposerStore.setState({ routeMode: 'auto' }));
    expect(field(nodeEl('gemini'), 'mode')).toBe('Auto 托管');
    expect(field(nodeEl('claude'), 'mode')).toBe('手动锁定');
    expect(document.querySelector('.canvas-triage[data-route-mode]')?.textContent).toBe('自动选择模型 · 含手动锁定');

    // 蓝图中的审查开关直接写 review store（按当前配置显示，没有「下次生效」）
    fireEvent.click(gate('r2'));
    expect(useReviewStore.getState().review.r2).toBe(false);
    expect(gate('r2').getAttribute('aria-checked')).toBe('false');
    expect(edgeClasses('r2')).toContain('muted');
    expect(within(gate('r2')).queryByText('下次生效')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '配置 规划 参数' }));
    expect(useUiStore.getState().drawer).toBe(NODE_DRAWER_PANEL);
    expect(useCanvasStore.getState().selectedRole).toBe('claude');
    expect(nodeEl('claude').classList.contains('selected')).toBe(true);
  });

  it.each(['dark', 'light'])('%s 主题：DAG 画板 DOM 不含内联颜色字面量，SVG 不带颜色属性', (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    seedSnapshot();
    seedRun(makeRun());
    const { container } = render(<TopologyCanvas />);
    const literal = new RegExp('#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![0-9a-z_-])|\\b(?:rg' + 'ba?|hs' + 'la?)\\s*\\(', 'i');
    const elements = Array.from(container.querySelectorAll('*'));
    expect(elements.length).toBeGreaterThan(100);
    for (const el of elements) {
      const style = el.getAttribute('style');
      if (style) expect(literal.test(style), `${el.tagName} style="${style}"`).toBe(false);
      for (const attr of ['fill', 'stroke', 'color', 'bgcolor']) {
        const value = el.getAttribute(attr);
        if (value !== null) expect(['none', 'currentColor']).toContain(value);
      }
    }
  });
});

/* ───────────────────────── 原地门禁 ↔ useReviewStore ↔ Composer D4 ───────────────────────── */

describe('M2 画布 · 原地门禁（共享 useReviewStore）', () => {
  it('R1 / R2 gate-pill 与 GUARD 内 R3 开关：与 Composer D4 弹层同一次提交内双向同步', () => {
    seedSnapshot();
    seedRun(makeRun());
    render(
      <>
        <TopologyCanvas />
        <ReviewPopover />
      </>,
    );
    const switches = within(board()).getAllByRole('switch');
    expect(switches.map((el) => el.getAttribute('data-gate')).sort()).toEqual(['r1', 'r2', 'r3']);
    expect(gate('r1').className).toContain('gate-pill');
    expect(gate('r2').className).toContain('gate-pill');
    expect(nodeEl('guard').contains(gate('r3'))).toBe(true);
    expect([gate('r1'), gate('r2'), gate('r3')].map((el) => el.getAttribute('aria-checked'))).toEqual(['true', 'true', 'true']);
    expect(gate('r3').textContent).toContain('R3 交付审查：开启（硬上限 2 轮）');

    fireEvent.click(screen.getByTestId('composer-review-trigger'));
    const dialog = screen.getByRole('dialog', { name: '对抗审查' });
    const popR1 = within(dialog).getByRole('switch', { name: 'R1 方案互审' });
    const popR2 = within(dialog).getByRole('switch', { name: 'R2 任务卡审阅' });

    // 画布 → store → Composer
    fireEvent.click(gate('r2'));
    expect(useReviewStore.getState().review.r2).toBe(false);
    expect(popR2.getAttribute('aria-checked')).toBe('false');
    expect(gate('r2').getAttribute('aria-checked')).toBe('false');
    expect(gate('r2').textContent).toContain('R2 任务卡审阅 · 短路');
    expect(within(gate('r2')).getByText('下次生效')).toBeTruthy();
    expect(screen.getByTestId('composer-review-trigger').textContent).toBe('对抗审查 2/3');
    // Q-M2-03：正在展示的 run 按启动快照执行，连线短路态不随开关改变
    expect(edgeClasses('r2')).not.toContain('muted');

    // Composer → store → 画布
    fireEvent.click(popR1);
    expect(gate('r1').getAttribute('aria-checked')).toBe('false');
    expect(gate('r1').className).toContain('d4-keep');
    expect(gate('r1').textContent).toContain('R1 互审 · 关（保留独立提案）');

    // store 外部变更（同一 act）→ 画布 R3 上限
    act(() => useReviewStore.getState().setReview({ r3Limit: 1 }));
    expect(gate('r3').textContent).toContain('硬上限 1 轮');
    fireEvent.click(gate('r3'));
    expect(useReviewStore.getState().review.r3).toBe(false);
    expect(within(dialog).getByRole('switch', { name: 'R3 交付审查' }).getAttribute('aria-checked')).toBe('false');
    expect(gate('r3').textContent).toContain('R3 交付审查：已短路（点击开启）');
  });

  it('总闸关闭：点击 R1 / R2 / R3 任一分项都先唤醒总闸再开启该门；短路边 muted，GUARD 显示「已短路」', () => {
    useReviewStore.setState({ review: { master: false, r1: false, r2: false, r3: false, r3Limit: 2 } });
    seedSnapshot();
    seedRun(makeRun({ review: { master: false, r1: true, r2: true, r3: true, r3Limit: 2 } }));
    render(
      <>
        <TopologyCanvas />
        <ReviewPopover />
      </>,
    );
    const trigger = screen.getByTestId('composer-review-trigger');
    expect(trigger.textContent).toBe('审查已关（留独立方案）');
    expect([gate('r1'), gate('r2'), gate('r3')].map((el) => el.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false']);
    expect(edgeClasses('r1')).toEqual(expect.arrayContaining(['muted', 'proposal-only']));
    expect(edgeClasses('r2')).toContain('muted');
    expect(edgeClasses('r3')).toContain('muted');
    expect(edge('r2').getAttribute('data-gate-off')).toBe('true');
    expect(edgeClasses('invoke')).not.toContain('muted');
    expect(nodeEl('guard').classList.contains('dimmed')).toBe(true);
    expect(nodeEl('guard').querySelector('[data-node-state="guard"]')?.textContent).toBe('已短路');
    expect(gate('r3').textContent).toContain('R3 交付审查：已短路（点击开启）');

    fireEvent.click(gate('r2'));
    expect(useReviewStore.getState().review).toEqual({ master: true, r1: false, r2: true, r3: false, r3Limit: 2 });
    expect(gate('r2').getAttribute('aria-checked')).toBe('true');
    expect(trigger.textContent).toBe('对抗审查 1/3');

    act(() => useReviewStore.getState().setReview({ master: false }));
    expect(trigger.textContent).toBe('审查已关（留独立方案）');
    fireEvent.click(gate('r3'));
    expect(useReviewStore.getState().review).toEqual({ master: true, r1: false, r2: true, r3: true, r3Limit: 2 });

    act(() => useReviewStore.getState().setReview({ master: false }));
    fireEvent.click(gate('r1'));
    expect(useReviewStore.getState().review).toEqual({ master: true, r1: true, r2: true, r3: true, r3Limit: 2 });
    expect(trigger.textContent).toBe('对抗审查 3/3');

    // 分项保存值为开、仅总闸关闭时：开关显示为关，点击后变为开（aria-checked 每次点击都翻转）
    act(() => useReviewStore.getState().setReview({ master: false }));
    expect(gate('r2').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(gate('r2'));
    expect(useReviewStore.getState().review).toEqual({ master: true, r1: true, r2: true, r3: true, r3Limit: 2 });
    expect(gate('r2').getAttribute('aria-checked')).toBe('true');
  });
});

/* ───────────────────────── 静止优先 ───────────────────────── */

describe('M2 画布 · 静止优先（空闲不运行任何动画）', () => {
  it('无 run 蓝图：没有流光 / 脉冲类名，getAnimations() 为空', () => {
    seedSnapshot();
    render(<TopologyCanvas />);
    expect(document.querySelector('[data-canvas-mode="blueprint"]')).not.toBeNull();
    expect(animatedElements()).toEqual([]);
    expect(runningAnimations()).toEqual([]);
  });

  it('终态 run（无在跑步骤）：没有流光、没有 running 模块；GUARD 显示 k / limit 轮', () => {
    seedSnapshot();
    seedRun(completedRun());
    render(<TopologyCanvas />);
    expect(document.querySelector('[data-canvas-mode="dag"]')).not.toBeNull();
    expect(animatedElements()).toEqual([]);
    expect(document.querySelectorAll('.dag-node.running')).toHaveLength(0);
    expect(document.querySelectorAll('.edge-path.is-active')).toHaveLength(0);
    expect(runningAnimations()).toEqual([]);
    expect(nodeEl('guard').querySelector('[data-node-state="guard"]')?.textContent).toBe('1 / 2 轮');
  });

  it('在跑 run 进入回放：回放帧是静态高亮（无流光），回到跟随后流光恢复', () => {
    seedSnapshot();
    seedRun(makeRun());
    render(<TopologyCanvas />);
    expect(animatedElements()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '回放上次编排' }));
    fireEvent.click(screen.getByRole('button', { name: '暂停回放' }));
    expect(board().getAttribute('data-live')).toBe('false');
    expect(animatedElements()).toEqual([]);
    expect(edgeClasses('invoke')).toContain('is-active');
    fireEvent.click(screen.getByRole('button', { name: '跟随当前运行' }));
    expect(board().getAttribute('data-live')).toBe('true');
    expect(animatedElements()).toEqual([edge('codex')]);
  });
});

/* ───────────────────────── 带风险通过（M0-F03 · F03 R1 m7） ───────────────────────── */

describe('M2 画布 · 派发模块「带风险通过」（F03 R1 m7）', () => {
  it('实时跟随：任务卡 riskFlags 非空 → 派发模块卡头渲染 RiskPassBadge、data-risk-pass="true"，摘要取 taskCardDigest', () => {
    const run = makeRun({
      taskCards: [
        taskCard('card-1', { riskFlags: [' review_risk_accepted ', 'review_risk_accepted', 'blocking_ignored'] }),
        taskCard('card-2', { seq: 2, stage: 'r2_review', r2Result: null, execState: 'pending' }),
      ],
    });
    const digest = taskCardDigest(run);
    expect(digest).toEqual({
      text: `2 张任务卡 · 已派发 1 · ${RISK_PASS_LABEL} 1`,
      riskCards: 1,
      riskFlags: ['review_risk_accepted', 'blocking_ignored'],
    });
    seedSnapshot();
    seedRun(run);
    render(<TopologyCanvas />);
    expect(board().getAttribute('data-live')).toBe('true');

    const assign = nodeEl('assign');
    expect(assign.getAttribute('data-risk-pass')).toBe('true');
    expect(assign.classList.contains('has-risk')).toBe(true);
    const badge = within(assign).getByTestId('risk-pass-badge');
    expect(badge.className).toBe('pill-badge warn risk-pass-badge');
    expect(badge.getAttribute('role')).toBe('note');
    expect(badge.textContent).toContain(RISK_PASS_LABEL);
    expect(badge.getAttribute('title')).toContain(`${RISK_PASS_LABEL}：`);
    // 徽标与状态胶囊同在卡头右侧
    expect(badge.closest('.node-strip-end')?.querySelector('[data-node-state="assign"]')).not.toBeNull();
    expect(assign.querySelector('.dn-desc')?.textContent).toBe(digest.text);
    // 只有派发模块带风险徽标
    for (const id of ['controller', 'claude', 'gemini', 'codex', 'guard']) {
      expect(nodeEl(id).hasAttribute('data-risk-pass')).toBe(false);
    }
    expect(document.querySelectorAll('[data-risk-pass="true"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-testid="risk-pass-badge"]')).toHaveLength(1);

    // 回放静态帧：不渲染带风险徽标，摘要回到模块说明
    fireEvent.click(screen.getByRole('button', { name: '回放上次编排' }));
    fireEvent.click(screen.getByRole('button', { name: '暂停回放' }));
    expect(board().getAttribute('data-live')).toBe('false');
    expect(nodeEl('assign').hasAttribute('data-risk-pass')).toBe(false);
    expect(within(nodeEl('assign')).queryByTestId('risk-pass-badge')).toBeNull();
    expect(nodeEl('assign').querySelector('.dn-desc')?.textContent).toBe(NODE_SPECS.assign.desc);

    // 回到跟随：恢复
    fireEvent.click(screen.getByRole('button', { name: '跟随当前运行' }));
    expect(nodeEl('assign').getAttribute('data-risk-pass')).toBe('true');
    expect(within(nodeEl('assign')).getByTestId('risk-pass-badge')).toBeTruthy();
  });

  it('没有带风险通过的任务卡（riskFlags 缺省 / 仅空白）：不渲染徽标，摘要不含「带风险通过」', () => {
    const run = makeRun({ taskCards: [taskCard('card-1'), taskCard('card-2', { seq: 2, riskFlags: ['  ', ''] })] });
    expect(taskCardDigest(run)).toEqual({ text: '2 张任务卡 · 已派发 2', riskCards: 0, riskFlags: [] });
    seedSnapshot();
    seedRun(run);
    render(<TopologyCanvas />);
    const assign = nodeEl('assign');
    expect(assign.hasAttribute('data-risk-pass')).toBe(false);
    expect(assign.classList.contains('has-risk')).toBe(false);
    expect(within(assign).queryByTestId('risk-pass-badge')).toBeNull();
    expect(assign.querySelector('.dn-desc')?.textContent).toBe('2 张任务卡 · 已派发 2');
  });
});

/* ───────────────────────── 回放（只用 DB 中的步骤） ───────────────────────── */

describe('M2 画布 · 回放上次编排（不伪造任何步骤）', () => {
  it('buildReplayFrames：每帧只含 run.steps 中已出现的步骤，时刻全部取自步骤自身的 DB 时间戳，末帧 = run.steps', () => {
    const steps: StepView[] = [
      makeStep(1, { kind: 'proposal', phase: 'planning', role: 'claude', state: 'done', created: 100, started: 500, ended: 4300 }),
      makeStep(2, { kind: 'proposal', phase: 'planning', role: 'gemini', state: 'done', created: 100, started: 520, ended: 4100 }),
      makeStep(3, { kind: 'r1_review', phase: 'planning', role: 'gemini', state: 'skipped', created: 4400, ended: 4400 }),
      makeStep(4, { kind: 'synthesis', phase: 'planning', role: 'claude', state: 'failed', created: 9000, started: 9400 }),
      makeStep(5, { kind: 'r2_review', phase: 'assign_tasks', role: 'gemini', state: 'pending', created: 13600 }),
    ];
    const run = makeRun({ steps });
    const frames = buildReplayFrames(run);
    // 事件：s1 开始/结束、s2 开始/结束、s3 短路、s4 开始 + 终态（结束时刻未记录）、s5 创建 = 8 帧
    expect(frames).toHaveLength(8);
    const byId = new Map(steps.map((step) => [step.id, step]));
    let previous = -Infinity;
    frames.forEach((frame, index) => {
      expect(frame.index).toBe(index);
      expect(frame.steps.length).toBeLessThanOrEqual(steps.length);
      for (const step of frame.steps) {
        const source = byId.get(step.id);
        expect(source).toBeDefined();
        expect({ ...step, state: source?.state }).toEqual(source);
      }
      const own = byId.get(frame.stepId);
      expect(own).toBeDefined();
      if (frame.at !== null) {
        expect([own?.createdAt, own?.startedAt, own?.endedAt]).toContain(frame.at);
        expect(frame.at).toBeGreaterThanOrEqual(previous);
        previous = frame.at;
      }
    });
    expect(frames.map((frame) => frame.at).filter((at) => at === null)).toHaveLength(1);
    expect(frames[frames.length - 1].at).toBeNull();
    expect(frames[frames.length - 1].label).toContain('时刻未记录');
    expect(frames[frames.length - 1].steps).toEqual(sortSteps(steps));
    expect(frames[0].steps.map((step) => [step.id, step.state])).toEqual([['step-1', 'running']]);
    expect(buildReplayFrames(makeRun({ steps: [] }))).toEqual([]);
  });

  it('控制岛回放：按真实时间逐帧重演节点与连线高亮，画布上只出现 DB 中的步骤', () => {
    vi.useFakeTimers();
    seedSnapshot();
    const run = completedRun();
    seedRun(run);
    render(<TopologyCanvas />);
    const stepIds = new Set(run.steps.map((step) => step.id));
    const assertOnlyDbSteps = (): void => {
      for (const el of Array.from(document.querySelectorAll('[data-step-id]'))) {
        expect(stepIds.has(el.getAttribute('data-step-id') ?? '')).toBe(true);
      }
    };

    fireEvent.click(screen.getByRole('button', { name: '回放上次编排' }));
    const status = screen.getByRole('status');
    expect(status.getAttribute('data-replay-total')).toBe('16');
    expect(status.getAttribute('data-replay-frame')).toBe('1');
    expect(status.textContent).toContain('规划 独立提案 开始');
    expect(nodeEl('claude').classList.contains('running')).toBe(true);
    expect(nodeEl('gemini').classList.contains('running')).toBe(false);
    expect(nodeEl('gemini').querySelector('[data-node-state="gemini"]')?.textContent).toBe('本次未派发');
    expect(edgeClasses('invoke')).toContain('is-active');
    expect(animatedElements()).toEqual([]);
    assertOnlyDbSteps();

    // JS 定时器推进（不是 CSS 动画）
    act(() => {
      vi.advanceTimersByTime(900);
    });
    expect(screen.getByRole('status').getAttribute('data-replay-frame')).toBe('2');
    expect(nodeEl('gemini').classList.contains('running')).toBe(true);
    expect(edgeClasses('r1')).toContain('is-active');
    assertOnlyDbSteps();

    fireEvent.click(screen.getByRole('button', { name: '暂停回放' }));
    fireEvent.click(screen.getByRole('button', { name: '下一帧' }));
    expect(screen.getByRole('status').getAttribute('data-replay-frame')).toBe('3');
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByRole('status').getAttribute('data-replay-frame')).toBe('3');
    assertOnlyDbSteps();
    expect(animatedElements()).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: '跟随当前运行' }));
    expect(screen.queryByRole('status')).toBeNull();
    expect(document.querySelectorAll('.edge-path.is-active')).toHaveLength(0);
  });
});

/* ───────────────────────── 底部悬浮控制岛 ───────────────────────── */

describe('M2 画布 · 底部悬浮控制岛', () => {
  it('恢复 Auto 托管：settings_update{ routeMode: auto, routePins: {} }，Composer 路由偏好同步', async () => {
    seedSnapshot();
    seedRun(makeRun());
    useOrchComposerStore.setState({
      routeMode: 'manual',
      routePins: { claude: { alias: 'fable', effort: 'high', node: REMOTE_A } },
    });
    render(<TopologyCanvas />);
    const dock = screen.getByRole('group', { name: '画布控制岛' });
    const restore = within(dock).getByRole('button', { name: '恢复 Auto 托管' }) as HTMLButtonElement;
    expect(restore.disabled).toBe(false);
    fireEvent.click(restore);
    await waitFor(() => expect(fake.ipc.settingsUpdate).toHaveBeenCalledWith({ routeMode: 'auto', routePins: {} }));
    await waitFor(() => expect(useOrchComposerStore.getState().routeMode).toBe('auto'));
    expect(useOrchComposerStore.getState().routePins).toEqual({});
    expect(useToastStore.getState().toasts.map((item) => item.title)).toContain('已恢复全部节点为中控 Auto 托管');
    await waitFor(() => expect(restore.disabled).toBe(true));
  });

  it('定位待决策：存在 pending 决策时切回对话视图并定位决策卡；控制岛与中控胶囊标注待决策', async () => {
    const decision: DecisionView = {
      id: 'dec-1',
      kind: 'r3_fuse',
      state: 'pending',
      taskCardId: null,
      stepId: 'step-7',
      anchorSpanId: 'sp-7',
      title: 'R3 交付审查达 2/2 轮硬上限（已熔断）',
      context: '第 2 轮仍缺少重载后的比对日志。',
      options: [{ choice: 'authorize_extra_round', label: '授权一轮', recommended: true, requiresConfirm: true, disabledReason: null }],
      choice: null,
      note: null,
      createdAt: T + 26500,
      resolvedAt: null,
      rev: 1,
    };
    seedSnapshot();
    seedRun(makeRun({ state: 'awaiting_decision', resumeState: 'execution', steps: COMPLETED_STEPS.slice(0, 7), decisions: [decision] }));
    useUiStore.setState({ view: 'canvas' });
    const card = document.createElement('div');
    card.setAttribute('data-decision-id', 'dec-1');
    card.innerHTML = '<button type="button">授权一轮</button>';
    document.body.appendChild(card);
    try {
      render(<TopologyCanvas />);
      expect(nodeEl('controller').querySelector('[data-node-state="controller"]')?.textContent).toBe('待决策');
      const locate = screen.getByRole('button', { name: '定位待决策' }) as HTMLButtonElement;
      expect(locate.disabled).toBe(false);
      fireEvent.click(locate);
      expect(useUiStore.getState().view).toBe('chat');
      await waitFor(() => expect(card.getAttribute('data-canvas-locate')).toBe('decision'));
      expect(document.activeElement).toBe(card.querySelector('button'));
    } finally {
      card.remove();
    }
  });

  it('没有待决策时「定位待决策」置灰；放大 / 平移后「适应画布」恢复视口', () => {
    seedSnapshot();
    seedRun(makeRun());
    render(<TopologyCanvas />);
    expect((screen.getByRole('button', { name: '定位待决策' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '放大画布' }));
    fireEvent.click(screen.getByRole('button', { name: '放大画布' }));
    act(() => useCanvasStore.getState().panBy(40, -24));
    expect(useCanvasStore.getState().viewport.zoom).toBeCloseTo(1.44, 5);
    expect(useCanvasStore.getState().viewport).toMatchObject({ x: 40, y: -24 });
    fireEvent.click(screen.getByRole('button', { name: '适应画布' }));
    expect(useCanvasStore.getState().viewport).toEqual({ x: 0, y: 0, zoom: 1 });
  });
});

/* ───────────────────────── 节点配置抽屉 ───────────────────────── */

describe('M2 画布 · 节点配置抽屉（registerDrawerPanel("node")）', () => {
  it('仅运行中的 Codex 将只读执行节点交给抽屉插槽', async () => {
    const run = makeRun();
    const when = vi.fn((ctx: WorkflowDrawerSectionContext) => ctx.enabledModules.includes('race'));
    registerUiExtension<WorkflowDrawerSectionContext>({
      id: 'race.test-executor',
      module: 'race',
      slot: 'workflow-drawer.section',
      order: 1,
      when,
      Component: lazy(async () => ({
        default: ({ ctx }: { ctx: WorkflowDrawerSectionContext }) => <span data-testid="executor-section">{ctx.runId}</span>,
      })),
    });
    try {
      useKernelModulesStore.setState({ status: 'ready', enabledModules: ['race'] });
      seedSnapshot();
      render(<><TopologyCanvas /><DrawerSlot /></>);
      const openCodex = () => fireEvent.click(screen.getByRole('button', { name: '配置 执行 参数' }));
      openCodex();
      expect(screen.getByTestId('node-config-drawer').getAttribute('data-role')).toBe('codex');
      expect(when).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '配置 审查 参数' }));
      act(() => seedRun(run));
      expect(when).not.toHaveBeenCalled();
      openCodex();
      const drawer = screen.getByTestId('node-config-drawer');
      expect((await within(drawer).findByTestId('executor-section')).textContent).toBe(run.id);
      expect(when).toHaveBeenCalledWith(expect.objectContaining({
        runId: run.id, projectId: run.projectId, readOnly: true, nodeId: 'codex',
        node: expect.objectContaining({ slot: 'executor', kind: 'execute' }),
      }));
    } finally {
      cleanup();
      clearUiExtensionsForTest();
      resetKernelModulesStore();
    }
  });

  it('画布 chunk 注册 node 面板；点击角色模块卡在 DrawerSlot 中打开该角色的配置抽屉', async () => {
    expect(getDrawerPanel(NODE_DRAWER_PANEL)).toBe(NodeConfigDrawer);
    seedSnapshot();
    seedRun(makeRun());
    render(
      <>
        <TopologyCanvas />
        <DrawerSlot />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: '配置 审查 参数' }));
    expect(useUiStore.getState().drawer).toBe(NODE_DRAWER_PANEL);
    const drawer = screen.getByTestId('node-config-drawer');
    expect(drawer.getAttribute('data-role')).toBe('gemini');
    expect(nodeEl('gemini').classList.contains('selected')).toBe(true);
    expect(within(drawer).getByText(`neon · xhigh @ ${LOCAL_LOCATION} · Auto 托管`)).toBeTruthy();
    expect(choiceValues('node').map((item) => item.value)).toEqual([LOCAL_NODE]);
    // agy 未被本机锁定：不出现本机锁定说明
    expect(drawer.querySelector('[data-field="local-lock"]')).toBeNull();
    await waitFor(() =>
      expect(fake.ipc.aliasesPreview).toHaveBeenCalledWith({ role: 'gemini', alias: 'carbon', effort: 'high', node: LOCAL_NODE }),
    );
    await waitFor(() => expect(screen.getByTestId('node-command-preview')).toBeTruthy());
  });

  it('Claude：alias · display；pending 档置灰并说明原因；本机锁定时节点只列同厂商远端节点（不含本机节点）且离线置灰；锁定说明取 localLockNote；aliases_preview；保存为 routePins', async () => {
    seedSnapshot();
    act(() => useCanvasStore.getState().selectRole('claude'));
    const close = vi.fn();
    render(<NodeConfigDrawer close={close} />);

    // 本机锁定说明由 nodeConfigModel.localLockNote 按工具与放置规则生成（不再写死 Claude 文案）
    const claudeRole = findRoleView(SNAPSHOT, 'claude');
    expect(claudeRole).not.toBeNull();
    const lockText = claudeRole ? localLockNote(SNAPSHOT, claudeRole, 'opus') : null;
    expect(lockText).toBe('策略锁定：安全策略禁止 Claude Code 在本机运行，本机节点不会出现在可选列表，只经远端节点运行。');
    const lockNote = screen.getByTestId('node-config-drawer').querySelector('[data-field="local-lock"]');
    expect(lockNote?.textContent).toContain(lockText ?? '—');
    expect(screen.getByTestId('node-config-drawer').textContent).not.toContain('Claude 当前只经远端节点运行');

    expect(choiceValues('alias').map((item) => item.text)).toEqual(['opus · Opus 5.5', 'fable · Fable 4']);

    const efforts = choiceValues('effort');
    expect(efforts.map((item) => [item.value, item.disabled])).toEqual([
      ['high', false],
      ['xhigh', false],
      ['max', true],
    ]);
    const max = document.querySelector<HTMLButtonElement>('[data-choice="effort"] button[data-value="max"]');
    expect(max?.getAttribute('title')).toBe(PENDING_EFFORT_REASON);
    const effortReasons = screen.getByRole('list', { name: 'Effort · 置灰原因' });
    expect(within(effortReasons).getByText(PENDING_EFFORT_REASON)).toBeTruthy();

    const nodes = choiceValues('node');
    expect(nodes.map((item) => item.value)).toEqual([REMOTE_A, REMOTE_B]);
    expect(nodes.map((item) => item.value)).not.toContain(LOCAL_NODE);
    expect(nodes.find((item) => item.value === REMOTE_B)).toMatchObject({ disabled: true });
    expect(nodes.find((item) => item.value === REMOTE_B)?.text).toContain('离线');
    expect(nodes.find((item) => item.value === REMOTE_A)).toMatchObject({ disabled: false });
    // 节点的运行方式只显示中立的传输方式（transportKindLabel）
    expect(nodes.find((item) => item.value === REMOTE_A)?.text).toBe(`${REMOTE_A}（${transportKindLabel(TRANSPORT)}） · 在线`);
    expect(screen.queryByRole('button', { name: /^Local（/ })).toBeNull();

    // 底层派发指令预览（aliases_preview，运行期占位符原样显示）
    await waitFor(() =>
      expect(fake.ipc.aliasesPreview).toHaveBeenCalledWith({ role: 'claude', alias: 'opus', effort: 'xhigh', node: REMOTE_A }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('node-command-preview').textContent).toBe(
        `node transport.mjs tasks create --agent claude --model opus --effort xhigh --node ${REMOTE_A} --prompt-file <promptFile>`,
      ),
    );

    // 切换别名：fable 只提供 high（listed）→ effort 回落到可选档，缺档置灰不降级
    fireEvent.click(screen.getByRole('button', { name: 'fable · Fable 4' }));
    expect(choiceValues('effort').map((item) => [item.value, item.disabled])).toEqual([
      ['high', false],
      ['xhigh', true],
      ['max', true],
    ]);
    expect(document.querySelector('[data-choice="effort"] button[aria-pressed="true"]')?.getAttribute('data-value')).toBe('high');
    fireEvent.click(screen.getByRole('button', { name: 'opus · Opus 5.5' }));
    fireEvent.click(screen.getByRole('button', { name: 'high · live' }));
    await waitFor(() =>
      expect(fake.ipc.aliasesPreview).toHaveBeenCalledWith({ role: 'claude', alias: 'opus', effort: 'high', node: REMOTE_A }),
    );

    // 置灰项点击无效
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${REMOTE_B}`) }));
    expect(document.querySelector('[data-choice="node"] button[aria-pressed="true"]')?.getAttribute('data-value')).toBe(REMOTE_A);

    fireEvent.click(screen.getByRole('button', { name: '保存为手动锁定' }));
    await waitFor(() =>
      expect(fake.ipc.settingsUpdate).toHaveBeenCalledWith({
        routeMode: 'manual',
        routePins: { claude: { alias: 'opus', effort: 'high', node: REMOTE_A } },
      }),
    );
    await waitFor(() => expect(useOrchComposerStore.getState().routeMode).toBe('manual'));
    expect(useOrchComposerStore.getState().routePins).toEqual({ claude: { alias: 'opus', effort: 'high', node: REMOTE_A } });
    await waitFor(() => expect(screen.getByRole('button', { name: '清除此角色锁定' })).toBeTruthy());
    expect((screen.getByRole('button', { name: '保存为手动锁定' }) as HTMLButtonElement).disabled).toBe(true);
    expect(close).not.toHaveBeenCalled();
  });
});

/* ───────────────────────── 别名级放置判定与后端覆盖 ───────────────────────── */

/** 放置规则（ts-rs 导出的 PlacementRule）；deviceScope 缺省为本机。 */
function placementRule(
  id: string,
  effect: PlacementRule['effect'],
  selector: Partial<PlacementRule['selector']>,
): PlacementRule {
  return { id, enabled: true, effect, origin: 'user', reason: null, selector: { deviceScope: 'local', ...selector } };
}

/**
 * 别名级放置夹具：claude 工具在本机未被后端禁用（localEnabled = true），是否允许完全由放置规则（离线预估）或后端预检
 * 逐别名判定；opus（opus-cli）与 fable（fable-cli）同厂商、同可执行工具。Claude 角色的节点按参数指定（第一个为默认节点）。
 */
function placementSnapshot(rules: PlacementRule[] | undefined, nodes: string[]): AliasSnapshot {
  return {
    ...SNAPSHOT,
    revision: 'rev-placement-test',
    policies: { envStripPatterns: [], envStripNames: [], placementRules: rules },
    roles: SNAPSHOT.roles.map((role) =>
      role.id === 'claude' ? { ...role, nodes, default: { ...role.default, node: nodes[0] } } : role,
    ),
    executables: SNAPSHOT.executables.map((exe) =>
      exe.id === 'claude' ? { ...exe, localEnabled: true, localDisabledReason: null } : exe,
    ),
  };
}

function seedPlacementSnapshot(snapshot: AliasSnapshot): void {
  useAliasesStore.setState({ status: 'ready', snapshot, error: null });
  fake.ipc.aliasesSnapshot.mockImplementation(async () => snapshot);
}

function roleOf(snapshot: AliasSnapshot, id: string) {
  const role = findRoleView(snapshot, id);
  if (role === null) throw new Error(`快照中缺少角色 ${id}`);
  return role;
}

function aliasOf(snapshot: AliasSnapshot, id: string): AliasView {
  const found = snapshot.aliases.find((item) => item.id === id);
  if (!found) throw new Error(`快照中缺少别名 ${id}`);
  return found;
}

function policyIssue(code: string, message: string): PreflightIssue {
  return { check: 'policy', driverId: 'claude', error: { code, message, retryable: false } as PreflightIssue['error'] };
}

function preflightReport(projectId: string, issues: PreflightIssue[]): PreflightReport {
  return {
    ready: issues.length === 0,
    projectId,
    workflowId: null,
    policy: 'strict',
    projectPathValid: true,
    activeWriteRunId: null,
    gitIndexLocked: null,
    targets: [{ driverId: 'claude', modelId: 'opus-cli', deviceId: null }],
    issues,
  };
}

function pressedValue(name: string): string | null {
  return document.querySelector(`[data-choice="${name}"] button[aria-pressed="true"]`)?.getAttribute('data-value') ?? null;
}

function choiceButton(name: string, value: string): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>(`[data-choice="${name}"] button[data-value="${value}"]`);
  if (!button) throw new Error(`缺少选项 ${name} = ${value}`);
  return button;
}

/** opus 的 xhigh 档部署独立模型（efforts[xhigh].cliModel），其余档位沿用别名默认模型 opus-cli。 */
function deepEffortSnapshot(rules: PlacementRule[], nodes: string[]): AliasSnapshot {
  const base = placementSnapshot(rules, nodes);
  return {
    ...base,
    aliases: base.aliases.map((item) =>
      item.id === 'opus'
        ? { ...item, efforts: [effort('high', 'live'), effort('xhigh', 'live', 'opus-deep-cli'), effort('max', 'pending')] }
        : item,
    ),
  };
}

/** 让后端预检挂起，直到测试显式给出结论（便于断言覆盖前后的界面）。 */
function holdPreflight(): { resolve?: (report: PreflightReport) => void } {
  const pending: { resolve?: (report: PreflightReport) => void } = {};
  fake.ipc.preflightCheck.mockImplementation(
    () =>
      new Promise<PreflightReport>((resolve) => {
        pending.resolve = resolve;
      }),
  );
  return pending;
}

describe('M2 画布 · 别名级放置判定与后端覆盖（nodeConfigModel · 后端预检为准）', () => {
  it('同一可执行工具下按 (provider, executable, cliModel, deviceId) 求值：只锁被规则命中的别名，其余合法别名仍可选', async () => {
    const denyOpus = placementRule('deny-opus-local', 'deny', { provider: 'Anthropic', executable: 'claude', model: 'opus-*' });
    const locked = placementSnapshot([denyOpus], [REMOTE_A, LOCAL_NODE]);
    const role = roleOf(locked, 'claude');
    const access = { rules: [denyOpus] };

    // 纯函数：同厂商、同工具，只有模型命中的 opus 在本机被锁；厂商按不区分大小写匹配
    const opusLocal = aliasPlacement(aliasOf(locked, 'opus'), LOCAL_NODE);
    expect(opusLocal).toEqual({ provider: 'anthropic', executable: 'claude', cliModel: 'opus-cli', deviceId: LOCAL_NODE });
    expect(localLockOf(locked, opusLocal, access)).toEqual({ policy: true, source: 'offline', overridden: false });
    expect(localLockOf(locked, aliasPlacement(aliasOf(locked, 'fable'), LOCAL_NODE), access)).toBeNull();

    // 设备参与求值：限定到具体设备的规则不影响其他设备上的同一别名
    const denyOnDevice = placementRule('deny-opus-device', 'deny', {
      executable: 'claude',
      model: 'opus-cli',
      deviceScope: { device: LOCAL_NODE },
    });
    expect(localLockOf(locked, opusLocal, { rules: [denyOnDevice] })).not.toBeNull();
    expect(localLockOf(locked, aliasPlacement(aliasOf(locked, 'opus'), 'workstation-b'), { rules: [denyOnDevice] })).toBeNull();

    // 有远端节点承载：opus 仍可选但只列远端节点；fable 照常可在本机运行
    expect(aliasChoices(locked, role, access).map((item) => [item.value, item.disabled])).toEqual([
      ['opus', false],
      ['fable', false],
    ]);
    expect(vendorNodes(locked, role, 'opus', access).map((node) => node.id)).toEqual([REMOTE_A]);
    expect(vendorNodes(locked, role, 'fable', access).map((node) => node.id)).toEqual([REMOTE_A, LOCAL_NODE]);
    expect(localLockNote(locked, role, 'opus', access)).toBe(
      '策略锁定：安全策略禁止 Claude Code（opus） 在本机运行，本机节点不会出现在可选列表，只经远端节点运行。',
    );
    expect(localLockNote(locked, role, 'fable', access)).toBeNull();

    // 角色只有本机节点：仅离线预估禁止时不置灰（防死锁：选中后以服务端预检为准），服务端判定禁止时才置灰并说明原因
    const onlyLocal = placementSnapshot([denyOpus], [LOCAL_NODE]);
    const localRole = roleOf(onlyLocal, 'claude');
    const offlineOpus = aliasChoices(onlyLocal, localRole, access)[0];
    expect(offlineOpus).toMatchObject({ value: 'opus', disabled: false, reason: null });
    expect(offlineOpus.note).toBe('离线预估：策略锁定：安全策略禁止 Claude Code（opus） 在本机运行；选中后以服务端预检结论为准');
    const backendDeny = { rules: [denyOpus], backend: { [placementKey(opusLocal)]: 'deny' as const } };
    expect(aliasChoices(onlyLocal, localRole, backendDeny).map((item) => [item.value, item.disabled, item.reason])).toEqual([
      ['opus', true, '策略锁定：安全策略禁止 Claude Code（opus） 在本机运行，且没有可承载它的远端节点'],
      ['fable', false, null],
    ]);

    // 抽屉：保留所选 opus（不静默换别名），本机节点在服务端核对前暂不列出并说明；可随时改选同工具的 fable
    seedPlacementSnapshot(onlyLocal);
    act(() => useCanvasStore.getState().selectRole('claude'));
    render(<NodeConfigDrawer close={vi.fn()} />);
    const drawer = screen.getByTestId('node-config-drawer');
    expect(choiceValues('alias').map((item) => [item.value, item.disabled])).toEqual([
      ['opus', false],
      ['fable', false],
    ]);
    expect(pressedValue('alias')).toBe('opus');
    expect(choiceValues('node')).toEqual([]);
    expect(drawer.querySelector('[data-field="local-lock"]')?.textContent).toContain(
      '离线预估：策略锁定：安全策略禁止 Claude Code（opus） 在本机运行；正在以服务端预检核对',
    );
    fireEvent.click(choiceButton('alias', 'fable'));
    expect(pressedValue('alias')).toBe('fable');
    expect(choiceValues('node').map((item) => item.value)).toEqual([LOCAL_NODE]);
    expect(drawer.querySelector('[data-field="local-lock"]')).toBeNull();
    await waitFor(() =>
      expect(fake.ipc.aliasesPreview).toHaveBeenCalledWith({ role: 'claude', alias: 'fable', effort: 'high', node: LOCAL_NODE }),
    );
    // 没有活动项目：不向后端预检核对，沿用离线预估
    expect(fake.ipc.preflightCheck).not.toHaveBeenCalled();
    expect(readPlacementOverrides().total).toBe(0);
  });

  it('离线预估允许、后端预检拒绝：以后端结论覆盖（本机节点移出、选择回落远端），显示覆盖提示并计数上报一次', async () => {
    const snapshot = placementSnapshot([], [LOCAL_NODE, REMOTE_A]);
    seedPlacementSnapshot(snapshot);
    useWorkspaceStore.setState({ activeProjectId: 'p-1' });
    const pending = holdPreflight();
    act(() => useCanvasStore.getState().selectRole('claude'));
    render(<NodeConfigDrawer close={vi.fn()} />);
    const drawer = screen.getByTestId('node-config-drawer');

    // 离线预估：没有规则命中 → 允许，本机节点可选且为默认
    expect(choiceValues('node').map((item) => item.value)).toEqual([LOCAL_NODE, REMOTE_A]);
    expect(pressedValue('node')).toBe(LOCAL_NODE);
    await waitFor(() => expect(fake.ipc.preflightCheck).toHaveBeenCalledTimes(1));
    expect(fake.ipc.preflightCheck).toHaveBeenCalledWith({
      projectId: 'p-1',
      targets: [{ driverId: 'claude', modelId: 'opus-cli', deviceId: null }],
    } satisfies PreflightReq);
    expect(drawer.querySelector('[data-field="placement-override"]')).toBeNull();
    expect(readPlacementOverrides().total).toBe(0);

    await act(async () => {
      pending.resolve?.(preflightReport('p-1', [policyIssue('PLACEMENT_RULE_DENIED', 'The active policy denies this placement')]));
    });

    const role = roleOf(snapshot, 'claude');
    const target = aliasPlacement(aliasOf(snapshot, 'opus'), LOCAL_NODE);
    const expectedNote = placementOverrideNote(snapshot, role, 'opus', { rules: [], backend: { [placementKey(target)]: 'deny' } });
    expect(expectedNote).toBe('以服务端预检为准：放置规则不允许 Claude Code（opus） 在本机运行，可选项已按服务端结论更新。');
    await waitFor(() => expect(drawer.querySelector('[data-field="placement-override"]')?.textContent).toContain(expectedNote ?? '—'));
    expect(drawer.querySelector('[data-field="local-lock"]')?.textContent).toContain(
      '策略锁定：安全策略禁止 Claude Code（opus） 在本机运行',
    );
    expect(choiceValues('node').map((item) => item.value)).toEqual([REMOTE_A]);
    expect(pressedValue('node')).toBe(REMOTE_A);
    expect(pressedValue('alias')).toBe('opus');
    expect(readPlacementOverrides()).toEqual({ total: 1, byTarget: { [placementKey(target)]: 1 } });
    await waitFor(() =>
      expect(fake.ipc.aliasesPreview).toHaveBeenCalledWith({ role: 'claude', alias: 'opus', effort: 'xhigh', node: REMOTE_A }),
    );
    // 同一作用域 + 目标只核对一次，计数不重复
    expect(fake.ipc.preflightCheck).toHaveBeenCalledTimes(1);
    expect(readPlacementOverrides().total).toBe(1);
  });

  it('离线预估禁止、后端预检降级为需确认：以后端为准恢复本机节点、撤下锁定说明，显示覆盖提示并计数上报', async () => {
    const denyOpus = placementRule('deny-opus-local', 'deny', { executable: 'claude', model: 'opus-*' });
    const snapshot = placementSnapshot([denyOpus], [REMOTE_A, LOCAL_NODE]);
    seedPlacementSnapshot(snapshot);
    useWorkspaceStore.setState({ activeProjectId: 'p-1' });
    const pending = holdPreflight();
    act(() => useCanvasStore.getState().selectRole('claude'));
    render(<NodeConfigDrawer close={vi.fn()} />);
    const drawer = screen.getByTestId('node-config-drawer');

    expect(choiceValues('node').map((item) => item.value)).toEqual([REMOTE_A]);
    expect(drawer.querySelector('[data-field="local-lock"]')).not.toBeNull();
    await waitFor(() => expect(fake.ipc.preflightCheck).toHaveBeenCalledTimes(1));

    await act(async () => {
      pending.resolve?.(preflightReport('p-1', [policyIssue('CONFIRMATION_REQUIRED', 'Placement rule requires confirmation')]));
    });

    await waitFor(() => expect(drawer.querySelector('[data-field="placement-override"]')).not.toBeNull());
    expect(drawer.querySelector('[data-field="placement-override"]')?.textContent).toContain(
      '以服务端预检为准：Claude Code（opus） 可以在本机运行',
    );
    expect(drawer.querySelector('[data-field="local-lock"]')).toBeNull();
    expect(choiceValues('node').map((item) => item.value)).toEqual([REMOTE_A, LOCAL_NODE]);
    // 当前选择仍可用：不擅自改动
    expect(pressedValue('node')).toBe(REMOTE_A);
    const target = aliasPlacement(aliasOf(snapshot, 'opus'), LOCAL_NODE);
    expect(readPlacementOverrides()).toEqual({ total: 1, byTarget: { [placementKey(target)]: 1 } });

    // judgePlacement：后端结论优先（source = backend）；需确认视为允许（运行时再确认），只有「是否禁止」不一致才算推翻
    expect(judgePlacement(target, { rules: [denyOpus], backend: { [placementKey(target)]: 'confirm' } })).toEqual({
      effect: 'confirm',
      source: 'backend',
      offline: 'deny',
      overridden: true,
    });
    expect(judgePlacement(target, { rules: [], backend: { [placementKey(target)]: 'confirm' } })).toEqual({
      effect: 'confirm',
      source: 'backend',
      offline: 'allow',
      overridden: false,
    });
  });

  it('仅 efforts[xhigh].cliModel 命中规则、离线误禁且无远端节点：别名保持可选，服务端判定允许后立即可用并可预览 / 保存', async () => {
    const denyDeep = placementRule('deny-opus-deep', 'deny', { executable: 'claude', model: 'opus-deep-*' });
    const snapshot = deepEffortSnapshot([denyDeep], [LOCAL_NODE]);
    const role = roleOf(snapshot, 'claude');
    const opus = aliasOf(snapshot, 'opus');
    const access = { rules: [denyDeep] };

    // 实际模型按档位求值：该档位的模型 → 别名默认模型
    expect(aliasPlacement(opus, LOCAL_NODE).cliModel).toBe('opus-cli');
    expect(aliasPlacement(opus, LOCAL_NODE, 'high').cliModel).toBe('opus-cli');
    expect(aliasPlacement(opus, LOCAL_NODE, 'max').cliModel).toBe('opus-cli');
    const deepLocal = aliasPlacement(opus, LOCAL_NODE, 'xhigh');
    expect(deepLocal).toEqual({ provider: 'anthropic', executable: 'claude', cliModel: 'opus-deep-cli', deviceId: LOCAL_NODE });
    expect(localPlacementOf(snapshot, role, 'opus', 'xhigh')).toEqual(deepLocal);
    expect(localLockOf(snapshot, aliasPlacement(opus, LOCAL_NODE, 'high'), access)).toBeNull();
    expect(localLockOf(snapshot, deepLocal, access)).toEqual({ policy: true, source: 'offline', overridden: false });
    expect(aliasChoices(snapshot, role, access, 'high')[0]).toMatchObject({ value: 'opus', disabled: false, note: null });
    const offline = aliasChoices(snapshot, role, access, 'xhigh')[0];
    expect(offline).toMatchObject({ value: 'opus', disabled: false, reason: null });
    expect(offline.note).toContain('离线预估');
    expect(vendorNodes(snapshot, role, 'opus', access, 'high').map((node) => node.id)).toEqual([LOCAL_NODE]);
    expect(vendorNodes(snapshot, role, 'opus', access, 'xhigh')).toEqual([]);
    const allowed = { rules: [denyDeep], backend: { [placementKey(deepLocal)]: 'allow' as const } };
    expect(vendorNodes(snapshot, role, 'opus', allowed, 'xhigh').map((node) => node.id)).toEqual([LOCAL_NODE]);

    seedPlacementSnapshot(snapshot);
    useWorkspaceStore.setState({ activeProjectId: 'p-1' });
    const pending = holdPreflight();
    act(() => useCanvasStore.getState().selectRole('claude'));
    render(<NodeConfigDrawer close={vi.fn()} />);
    const drawer = screen.getByTestId('node-config-drawer');

    // 默认选择（opus · xhigh）保活：不置灰、不换别名；服务端核对前本机节点暂不列出
    expect(choiceValues('alias').map((item) => [item.value, item.disabled])).toEqual([
      ['opus', false],
      ['fable', false],
    ]);
    expect(pressedValue('alias')).toBe('opus');
    expect(pressedValue('effort')).toBe('xhigh');
    expect(choiceValues('node')).toEqual([]);
    expect(drawer.querySelector('[data-field="local-lock"]')?.textContent).toContain('离线预估');
    // 以该档位的实际模型向服务端预检核对
    await waitFor(() => expect(fake.ipc.preflightCheck).toHaveBeenCalledTimes(1));
    expect(fake.ipc.preflightCheck).toHaveBeenCalledWith({
      projectId: 'p-1',
      targets: [{ driverId: 'claude', modelId: 'opus-deep-cli', deviceId: null }],
    } satisfies PreflightReq);

    await act(async () => {
      pending.resolve?.(preflightReport('p-1', []));
    });

    await waitFor(() => expect(choiceValues('node').map((item) => item.value)).toEqual([LOCAL_NODE]));
    expect(pressedValue('node')).toBe(LOCAL_NODE);
    expect(pressedValue('alias')).toBe('opus');
    expect(drawer.querySelector('[data-field="local-lock"]')).toBeNull();
    expect(drawer.querySelector('[data-field="placement-override"]')?.textContent).toContain(
      '以服务端预检为准：Claude Code（opus） 可以在本机运行',
    );
    expect(readPlacementOverrides()).toEqual({ total: 1, byTarget: { [placementKey(deepLocal)]: 1 } });
    await waitFor(() =>
      expect(fake.ipc.aliasesPreview).toHaveBeenCalledWith({ role: 'claude', alias: 'opus', effort: 'xhigh', node: LOCAL_NODE }),
    );
    expect(screen.getByRole('button', { name: '保存为手动锁定' }).hasAttribute('disabled')).toBe(false);
  });

  it('切换思考强度：按该档位的实际模型重新判定放置（命中规则的档位移出本机节点，切回后恢复），不静默换别名', async () => {
    const denyDeep = placementRule('deny-opus-deep', 'deny', { executable: 'claude', model: 'opus-deep-*' });
    seedPlacementSnapshot(deepEffortSnapshot([denyDeep], [LOCAL_NODE]));
    act(() => useCanvasStore.getState().selectRole('claude'));
    render(<NodeConfigDrawer close={vi.fn()} />);
    const drawer = screen.getByTestId('node-config-drawer');
    expect(pressedValue('effort')).toBe('xhigh');
    expect(choiceValues('node')).toEqual([]);

    fireEvent.click(choiceButton('effort', 'high'));
    expect(pressedValue('effort')).toBe('high');
    expect(pressedValue('alias')).toBe('opus');
    expect(choiceValues('node').map((item) => item.value)).toEqual([LOCAL_NODE]);
    expect(pressedValue('node')).toBe(LOCAL_NODE);
    expect(drawer.querySelector('[data-field="local-lock"]')).toBeNull();
    await waitFor(() =>
      expect(fake.ipc.aliasesPreview).toHaveBeenCalledWith({ role: 'claude', alias: 'opus', effort: 'high', node: LOCAL_NODE }),
    );

    fireEvent.click(choiceButton('effort', 'xhigh'));
    expect(pressedValue('effort')).toBe('xhigh');
    expect(pressedValue('alias')).toBe('opus');
    expect(choiceValues('node')).toEqual([]);
    expect(drawer.querySelector('[data-field="local-lock"]')?.textContent).toContain('离线预估');
    expect(screen.getByRole('button', { name: '保存为手动锁定' }).hasAttribute('disabled')).toBe(true);
    // 没有活动项目：不向后端预检核对，沿用离线预估
    expect(fake.ipc.preflightCheck).not.toHaveBeenCalled();
  });

  it('R2 · NEW-m01：后端无法核对时撤销本次登记，切换后再次渲染即对同一目标重新核对；取得结论后不再重复核对', async () => {
    const snapshot = placementSnapshot([], [LOCAL_NODE, REMOTE_A]);
    seedPlacementSnapshot(snapshot);
    useWorkspaceStore.setState({ activeProjectId: 'p-1' });
    act(() => useCanvasStore.getState().selectRole('claude'));
    const view = render(<NodeConfigDrawer close={vi.fn()} />);
    const drawer = screen.getByTestId('node-config-drawer');
    const pause = (): Promise<void> => act(async () => new Promise<void>((done) => setTimeout(done, 30)));

    // 缺省：后端无法核对（NOT_IMPLEMENTED）→ 沿用离线预估，本机节点仍可选，不显示覆盖提示
    await waitFor(() => expect(fake.ipc.preflightCheck).toHaveBeenCalled());
    await pause();
    expect(choiceValues('node').map((item) => item.value)).toEqual([LOCAL_NODE, REMOTE_A]);
    expect(drawer.querySelector('[data-field="placement-override"]')).toBeNull();
    const failed = fake.ipc.preflightCheck.mock.calls.length;

    // 后端恢复后：切到远端节点（再次渲染）即对同一目标重新核对，不会永久停在待核对
    fake.ipc.preflightCheck.mockImplementation(async () =>
      preflightReport('p-1', [policyIssue('PLACEMENT_RULE_DENIED', 'The active policy denies this placement')]),
    );
    fireEvent.click(choiceButton('node', REMOTE_A));
    await waitFor(() => expect(fake.ipc.preflightCheck.mock.calls.length).toBeGreaterThan(failed));
    expect(fake.ipc.preflightCheck).toHaveBeenLastCalledWith({
      projectId: 'p-1',
      targets: [{ driverId: 'claude', modelId: 'opus-cli', deviceId: null }],
    } satisfies PreflightReq);
    await waitFor(() => expect(drawer.querySelector('[data-field="placement-override"]')).not.toBeNull());
    expect(choiceValues('node').map((item) => item.value)).toEqual([REMOTE_A]);

    // 已取得后端结论：之后的渲染不再重复核对
    await pause();
    const settled = fake.ipc.preflightCheck.mock.calls.length;
    view.rerender(<NodeConfigDrawer close={vi.fn()} />);
    await pause();
    expect(fake.ipc.preflightCheck).toHaveBeenCalledTimes(settled);
  });
});

/* ───────────────────────── 源码约束（FA-01 / 独立 chunk / 动画预算） ───────────────────────── */

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

/** 与 topology-canvas.test.tsx 相同：node 内置模块以非字面量说明符动态导入（tsconfig 不引入 @types/node）。 */
async function readSource(rel: string): Promise<string> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const url = (await import(/* @vite-ignore */ urlSpec)) as NodeUrl;
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

const HEX_LITERAL = new RegExp('#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![0-9a-z_-])', 'i');
const FUNC_LITERAL = new RegExp('\\b(?:rg' + 'ba?|hs' + 'la?)\\s*\\(', 'i');

const CANVAS_SOURCES: readonly string[] = [
  '../TopologyCanvas.tsx',
  '../DagBoard.tsx',
  '../ParamBay.tsx',
  '../FloatDock.tsx',
  '../NodeConfigDrawer.tsx',
  '../canvasModel.ts',
  '../canvasStore.ts',
  '../nodeConfigModel.ts',
  '../routeSettings.ts',
  '../../../styles/canvas.css',
];

describe('M2 画布 · 源码约束', () => {
  it.each(CANVAS_SOURCES)('零颜色字面量、不 import ../board/**：%s', async (rel) => {
    const source = await readSource(rel);
    expect(source.length).toBeGreaterThan(500);
    expect(source.split(/\r?\n/).filter((line) => HEX_LITERAL.test(line) || FUNC_LITERAL.test(line))).toEqual([]);
    expect(source).not.toMatch(/from\s+['"](?:\.\.\/)+(?:components\/)?board\//);
  });

  it('TopologyCanvas 自行引入 canvas.css（留在画布 chunk 内）', async () => {
    const source = await readSource('../TopologyCanvas.tsx');
    expect(source).toContain("import '../../styles/canvas.css';");
    expect(source).toContain('registerDrawerPanel(NODE_DRAWER_PANEL, NodeConfigDrawer)');
  });

  it('canvas.css：唯一的动画是 .active-flow 的 stroke-dashoffset 流光；reduced-motion 下全部关闭', async () => {
    const css = (await readSource('../../../styles/canvas.css')).replace(/\/\*[\s\S]*?\*\//g, '');
    const keyframes = Array.from(css.matchAll(/@keyframes\s+([\w-]+)\s*\{([\s\S]*?)\}\s*\}/g));
    expect(keyframes.map((match) => match[1])).toEqual(['canvas-flow-dash']);
    expect(keyframes[0][2]).toContain('stroke-dashoffset');

    const rules = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g)).map((match) => ({
      selector: match[1].trim(),
      body: match[2],
    }));
    const animated = rules.filter((rule) => /(?:^|[\s;])animation(?:-name)?\s*:/.test(rule.body));
    expect(animated.length).toBeGreaterThan(0);
    for (const rule of animated) {
      if (/animation\s*:\s*none\b/.test(rule.body)) continue;
      expect(rule.selector).toContain('.active-flow');
    }

    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(css.includes('@media (prefers-reduced-motion: reduce)')).toBe(true);
    expect(reduced).toContain('.edge-path.active-flow');
    expect(reduced).toMatch(/animation:\s*none\s*!important/);
    expect(reduced).toMatch(/transition:\s*none\s*!important/);
  });
});

/* ───────────────────────── M1-F05 · 席位定位（内置模板回退到节点配置抽屉） ───────────────────────── */

describe('M1-F05 · 席位定位请求 → 内置模板回退到节点配置抽屉', () => {
  const originalScroll = Element.prototype.scrollIntoView;
  let scrolled: Element[] = [];
  let builtinId = '';

  beforeEach(async () => {
    scrolled = [];
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
      scrolled.push(this);
    };
    builtinId = (await import('../../../ipc/types')).BUILTIN_WORKFLOW_ID;
    seedSnapshot();
    seedRun(makeRun());
  });

  afterEach(() => {
    Element.prototype.scrollIntoView = originalScroll;
  });

  function renderCanvas() {
    return render(
      <>
        <TopologyCanvas />
        <DrawerSlot />
      </>,
    );
  }

  /** 节点配置抽屉按目标角色打开，席位选择组锚点滚动入视 + 获得焦点 + 带高亮标记；请求已被消费；编辑器未挂载。 */
  async function expectSeatGroupLocated(role: string): Promise<HTMLElement> {
    const drawer = await screen.findByTestId('node-config-drawer');
    expect(drawer.getAttribute('data-role')).toBe(role);
    const anchor = drawer.querySelector<HTMLElement>('[data-section="seat"]');
    if (!anchor) throw new Error('席位选择组锚点未渲染');
    await waitFor(() => expect(document.activeElement).toBe(anchor));
    expect(anchor.getAttribute('data-canvas-locate')).toBe('seat');
    expect(scrolled).toContain(anchor);
    expect(useUiStore.getState().seatSectionRequest).toBeNull();
    expect(screen.queryByRole('region', { name: '编辑流程' })).toBeNull();
    expect(document.querySelector('.wfe-drawer')).toBeNull();
    // 席位选择组的三组选项与抽屉既有保存入口保持不变
    expect(Array.from(anchor.querySelectorAll('[data-choice]')).map((group) => group.getAttribute('data-choice'))).toEqual(['alias', 'effort', 'node']);
    expect(choiceValues('alias').length).toBeGreaterThan(0);
    expect(within(drawer).getByRole('button', { name: '保存为手动锁定' })).toBeTruthy();
    return anchor;
  }

  it('(c) 内置模板目标：经 NODE_SPECS 映射角色 → 打开节点配置抽屉（不挂载编辑器）→ 定位席位选择组；请求只消费一次、重复渲染不重复跳转', async () => {
    const view = renderCanvas();
    expect(NODE_SPECS.gemini.role).toBe('gemini');
    act(() => useUiStore.getState().openSeatSection({ templateId: builtinId, nodeId: 'gemini' }));
    expect(useUiStore.getState().view).toBe('canvas');
    expect(useUiStore.getState().drawer).toBe(NODE_DRAWER_PANEL);
    const anchor = await expectSeatGroupLocated('gemini');
    expect(useCanvasStore.getState().selectedRole).toBe('gemini');

    anchor.blur();
    view.rerender(
      <>
        <TopologyCanvas />
        <DrawerSlot />
      </>,
    );
    expect(document.activeElement).not.toBe(anchor);
    expect(useUiStore.getState().seatSectionRequest).toBeNull();
  });

  it('抽屉已对同一角色打开：直接定位到席位选择组', async () => {
    renderCanvas();
    fireEvent.click(screen.getByRole('button', { name: '配置 审查 参数' }));
    const drawer = screen.getByTestId('node-config-drawer');
    expect(drawer.getAttribute('data-role')).toBe('gemini');
    expect(document.activeElement).not.toBe(drawer.querySelector('[data-section="seat"]'));
    act(() => useUiStore.getState().openSeatSection({ templateId: builtinId, nodeId: 'gemini' }));
    await expectSeatGroupLocated('gemini');
  });

  it('目标节点映射为 null（无席位节点）：不打开抽屉，请求被消费', async () => {
    renderCanvas();
    expect(NODE_SPECS.assign.role).toBeNull();
    act(() => useUiStore.getState().openSeatSection({ templateId: builtinId, nodeId: 'assign' }));
    await waitFor(() => expect(useUiStore.getState().seatSectionRequest).toBeNull());
    expect(useUiStore.getState().drawer).toBeNull();
    expect(screen.queryByTestId('node-config-drawer')).toBeNull();
  });

  it('seatRoleOf / targetsEditableTemplate：按任务卡经运行中最近的评审步骤解析节点再映射角色；只有非内置模板才交给编辑器', async () => {
    const { seatRoleOf, targetsEditableTemplate } = await import('../NodeConfigDrawer');
    const run = {
      taskCards: [{ id: 'c1', cardKey: 'TC-01' }],
      steps: [
        { taskCardId: 'c1', kind: 'r1_review', workflowNodeId: null, role: 'claude' },
        { taskCardId: 'c1', kind: 'execute', workflowNodeId: null, role: 'codex' },
        { taskCardId: 'c1', kind: 'r2_review', workflowNodeId: null, role: 'gemini' },
      ],
    } as unknown as Pick<OrchestrationRunView, 'taskCards' | 'steps'>;
    expect(seatRoleOf({ cardKey: 'TC-01' }, run)).toBe('gemini');
    expect(seatRoleOf({ nodeId: 'codex' }, null)).toBe('codex');
    expect(seatRoleOf({ nodeId: 'guard' }, run)).toBeNull();
    expect(seatRoleOf({ cardKey: 'TC-99' }, run)).toBeNull();
    expect(seatRoleOf({}, run)).toBeNull();
    const workflows = [
      { id: builtinId, builtin: true },
      { id: 'wf-mine', builtin: false },
    ];
    expect(targetsEditableTemplate({ templateId: 'wf-mine' }, workflows)).toBe(true);
    expect(targetsEditableTemplate({ templateId: builtinId }, workflows)).toBe(false);
    expect(targetsEditableTemplate({ templateId: 'wf-gone' }, workflows)).toBe(false);
    expect(targetsEditableTemplate({ nodeId: 'gemini' }, workflows)).toBe(false);
  });
});
