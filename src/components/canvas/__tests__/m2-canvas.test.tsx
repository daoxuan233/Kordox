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
 *   （Claude 不含 local-win）、离线置灰、aliases_preview、保存为 routePins（routeMode = manual）。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（不引用开发态 mock 目录，G0）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  type RouteEntryView,
  type Settings,
  type StepView,
} from '../../../ipc/types';
import { resetAliasesStore, useAliasesStore } from '../../../state/aliases';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { getDrawerPanel } from '../../../state/drawerRegistry';
import { resetOrchestrationStore, useOrchestrationStore } from '../../../state/orchestration';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { resetReviewStore, useReviewStore } from '../../../state/review';
import { useToastStore } from '../../../state/toast';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { ReviewPopover } from '../../composer/ReviewPopover';
import { resetOrchComposerStore, useOrchComposerStore } from '../../composer/orchComposerStore';
import { DrawerSlot } from '../../layout/DrawerSlot';
import { buildReplayFrames, sortSteps } from '../canvasModel';
import { NODE_DRAWER_PANEL, resetCanvasStore, useCanvasStore } from '../canvasStore';
import { NodeConfigDrawer } from '../NodeConfigDrawer';
import { PENDING_EFFORT_REASON } from '../nodeConfigModel';
import { TopologyCanvas } from '../TopologyCanvas';

const fake = vi.hoisted(() => ({
  ipc: {
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
    aliasesSnapshot: vi.fn(),
    aliasesPreview: vi.fn(),
    settingsUpdate: vi.fn(),
    orchGet: vi.fn(),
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

function effort(level: AliasEffortView['effort'], verified: AliasEffortView['verified'], cliModel: string | null = null): AliasEffortView {
  return { effort: level, cliModel, verified, verifiedAt: null, verifiedVia: verified === 'live' ? 'mac-bridge@mac-1' : null };
}

function alias(id: string, display: string, provider: string, executable: string, efforts: AliasEffortView[]): AliasView {
  return { id, display, provider, executable, enabled: true, cliModel: `${id}-cli`, efforts, notes: null };
}

/** 别名快照：claude 角色的 nodes 被刻意「伪造」加入 local-win（且该节点声称支持 anthropic），用来证明 U-01 过滤。 */
const SNAPSHOT: AliasSnapshot = {
  schemaVersion: '2.0',
  revision: 'rev-canvas-test',
  sourcePath: 'config/model-aliases.json',
  sourceSha256: 'b'.repeat(64),
  loadedAt: T,
  issues: [],
  policies: { allowLocalAnthropic: false, envStripPatterns: [], envStripNames: [] },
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
      nodes: ['local-win'],
      default: { alias: 'hydrogen', effort: 'low', node: 'local-win' },
      available: true,
      unavailableReason: null,
    },
    {
      id: 'claude',
      display: 'Claude',
      providers: ['anthropic'],
      aliases: ['opus', 'fable'],
      efforts: ['high', 'xhigh', 'max'],
      nodes: ['mac-1', 'mac-2', 'local-win'],
      default: { alias: 'opus', effort: 'xhigh', node: 'mac-1' },
      available: true,
      unavailableReason: null,
    },
    {
      id: 'gemini',
      display: 'Gemini',
      providers: ['google'],
      aliases: ['carbon', 'neon'],
      efforts: ['high', 'xhigh'],
      nodes: ['local-win'],
      default: { alias: 'carbon', effort: 'high', node: 'local-win' },
      available: true,
      unavailableReason: null,
    },
    {
      id: 'codex',
      display: 'Codex',
      providers: ['openai'],
      aliases: ['sol'],
      efforts: ['high', 'xhigh'],
      nodes: ['local-win'],
      default: { alias: 'sol', effort: 'high', node: 'local-win' },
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
    { id: 'agy', display: 'agy', enabled: true, localEnabled: true, localDisabledReason: null, bridgeAgent: null, supportsProviders: ['google'] },
    { id: 'codex', display: 'Codex CLI', enabled: true, localEnabled: true, localDisabledReason: null, bridgeAgent: null, supportsProviders: ['openai'] },
    { id: 'claude', display: 'Claude Code', enabled: true, localEnabled: false, localDisabledReason: 'U-01', bridgeAgent: 'claude', supportsProviders: ['anthropic'] },
  ],
  runners: [
    { id: 'local', display: 'LocalCliRunner', enabled: true },
    { id: 'mac-bridge', display: 'MacBridgeCliRunner', enabled: true },
  ],
  nodes: [
    { id: 'local-win', display: 'Local Win', runner: 'local', enabled: true, providers: ['google', 'openai', 'anthropic'], agents: ['agy', 'codex'], bridgeNode: null },
    { id: 'mac-1', display: 'mac-1', runner: 'mac-bridge', enabled: true, providers: ['anthropic'], agents: ['claude'], bridgeNode: 'mac-1' },
    { id: 'mac-2', display: 'mac-2', runner: 'mac-bridge', enabled: true, providers: ['anthropic'], agents: ['claude'], bridgeNode: 'mac-2' },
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
    display: id === 'local-win' ? 'Local Win' : id,
    runner,
    enabled: true,
    online,
    agents: runner === 'local' ? ['agy', 'codex'] : ['claude'],
    providers,
    runningSpans: 0,
    lastProbeAt: T,
    detail: online === false ? 'bridge 心跳超时' : null,
  };
}

const NODES: NodeStatus[] = [
  nodeRow('local-win', 'local', true, ['google', 'openai']),
  nodeRow('mac-1', 'mac-bridge', true, ['anthropic']),
  nodeRow('mac-2', 'mac-bridge', false, ['anthropic']),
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
  { role: 'controller', alias: 'hydrogen', effort: 'low', node: 'local-win', runner: 'local', source: 'default', adjustment: null },
  { role: 'claude', alias: 'fable', effort: 'high', node: 'mac-1', runner: 'mac-bridge', source: 'pin', adjustment: null },
  { role: 'gemini', alias: 'neon', effort: 'xhigh', node: 'local-win', runner: 'local', source: 'tier', adjustment: null },
  { role: 'codex', alias: 'sol', effort: 'xhigh', node: 'local-win', runner: 'local', source: 'tier', adjustment: CODEX_ADJUSTMENT },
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
    review: defaultReviewConfig(),
    aliasesRevision: SNAPSHOT.revision,
    steps: LIVE_STEPS,
    taskCards: [],
    reviews: [],
    decisions: [],
    summarySpanId: null,
    replanCount: 0,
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
    args: ['bridge.mjs', 'tasks', 'create', '--agent', req.role, '--model', String(req.alias), '--effort', String(req.effort),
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
    cli: [cliRow('agy'), cliRow('codex'), cliRow('mac-bridge')],
    nodes: NODES,
    cliError: null,
    nodesError: null,
  });
  fake.ipc.aliasesSnapshot.mockImplementation(async () => SNAPSHOT);
  fake.ipc.aliasesPreview.mockImplementation(async (req: AliasesPreviewReq) => commandPreview(req));
  fake.ipc.settingsUpdate.mockImplementation(async (patch: Partial<Settings>) => ({ ...BASE_SETTINGS, ...patch }));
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
    expect(field(claude, 'location')).toBe('mac-1 · mac-bridge');
    const gemini = nodeEl('gemini');
    expect([field(gemini, 'alias'), field(gemini, 'effort'), field(gemini, 'mode')]).toEqual(['neon', 'xhigh', 'Auto 托管']);
    expect(field(gemini, 'location')).toBe('Local Win · 原生 CLI');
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
    expect(field(claude, 'location')).toBe('mac-1 · mac-bridge');
    expect(claude.querySelector('[data-node-state="claude"]')?.textContent).toBe('mac-1 可用');
    const gemini = nodeEl('gemini');
    expect([field(gemini, 'alias'), field(gemini, 'effort'), field(gemini, 'mode')]).toEqual(['carbon', 'high', '角色默认']);
    expect(field(gemini, 'location')).toBe('Local Win · 原生 CLI');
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

    fireEvent.click(screen.getByRole('button', { name: '配置 Claude 主控 参数' }));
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
    expect(status.textContent).toContain('Claude 独立提案 开始');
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
      routePins: { claude: { alias: 'fable', effort: 'high', node: 'mac-1' } },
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
    fireEvent.click(screen.getByRole('button', { name: '配置 Gemini 协同审查 参数' }));
    expect(useUiStore.getState().drawer).toBe(NODE_DRAWER_PANEL);
    const drawer = screen.getByTestId('node-config-drawer');
    expect(drawer.getAttribute('data-role')).toBe('gemini');
    expect(nodeEl('gemini').classList.contains('selected')).toBe(true);
    expect(within(drawer).getByText('neon · xhigh @ Local Win · 原生 CLI · Auto 托管')).toBeTruthy();
    expect(choiceValues('node').map((item) => item.value)).toEqual(['local-win']);
    await waitFor(() =>
      expect(fake.ipc.aliasesPreview).toHaveBeenCalledWith({ role: 'gemini', alias: 'carbon', effort: 'high', node: 'local-win' }),
    );
    await waitFor(() => expect(screen.getByTestId('node-command-preview')).toBeTruthy());
  });

  it('Claude：alias · display；pending 档置灰并说明原因；节点只列同厂商（不含 local-win）且离线置灰；aliases_preview；保存为 routePins', async () => {
    seedSnapshot();
    act(() => useCanvasStore.getState().selectRole('claude'));
    const close = vi.fn();
    render(<NodeConfigDrawer close={close} />);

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
    expect(nodes.map((item) => item.value)).toEqual(['mac-1', 'mac-2']);
    expect(nodes.map((item) => item.value)).not.toContain('local-win');
    expect(nodes.find((item) => item.value === 'mac-2')).toMatchObject({ disabled: true });
    expect(nodes.find((item) => item.value === 'mac-2')?.text).toContain('离线');
    expect(nodes.find((item) => item.value === 'mac-1')).toMatchObject({ disabled: false });
    expect(screen.queryByRole('button', { name: /Local Win|local-win/ })).toBeNull();

    // 底层派发指令预览（aliases_preview，运行期占位符原样显示）
    await waitFor(() =>
      expect(fake.ipc.aliasesPreview).toHaveBeenCalledWith({ role: 'claude', alias: 'opus', effort: 'xhigh', node: 'mac-1' }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('node-command-preview').textContent).toBe(
        'node bridge.mjs tasks create --agent claude --model opus --effort xhigh --node mac-1 --prompt-file <promptFile>',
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
      expect(fake.ipc.aliasesPreview).toHaveBeenCalledWith({ role: 'claude', alias: 'opus', effort: 'high', node: 'mac-1' }),
    );

    // 置灰项点击无效
    fireEvent.click(screen.getByRole('button', { name: /^mac-2/ }));
    expect(document.querySelector('[data-choice="node"] button[aria-pressed="true"]')?.getAttribute('data-value')).toBe('mac-1');

    fireEvent.click(screen.getByRole('button', { name: '保存为手动锁定' }));
    await waitFor(() =>
      expect(fake.ipc.settingsUpdate).toHaveBeenCalledWith({
        routeMode: 'manual',
        routePins: { claude: { alias: 'opus', effort: 'high', node: 'mac-1' } },
      }),
    );
    await waitFor(() => expect(useOrchComposerStore.getState().routeMode).toBe('manual'));
    expect(useOrchComposerStore.getState().routePins).toEqual({ claude: { alias: 'opus', effort: 'high', node: 'mac-1' } });
    await waitFor(() => expect(screen.getByRole('button', { name: '清除此角色锁定' })).toBeTruthy());
    expect((screen.getByRole('button', { name: '保存为手动锁定' }) as HTMLButtonElement).disabled).toBe(true);
    expect(close).not.toHaveBeenCalled();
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
