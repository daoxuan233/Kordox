/**
 * M2-FE-04 WorkBoard 完整版测试（m2-plan §3.4 / §5.4 M2-FE-04 DoD · M2-DoD-03 · FA-01 / FA-06b / FA-13 / FA-15）。
 *
 * 覆盖：
 * - 并发阶梯：串行 / 首尾相接（串行接力）/ 并行扇出 / 并行 + 接力组的阶梯点、折线与面积 path（逐字快照）、峰值标签、
 *   文字摘要（role="img" aria-label）与调度形态胶囊；派发胶囊合并（1 s 内 fanout ×N）与 at = null「未记录」。
 * - 派发箭线 overlay：父 segment 右端 → 子 segment 左端折线；fanout 实线 / relay 虚线 / at = null 虚线 +「未记录」。
 * - 6 种形状：鼠标悬停与键盘聚焦两条路径都出现全局唯一详卡；字段三态（缺失「未记录」、真实 0 为 0、无伪造 0）；
 *   点击打开 'event' 抽屉（DrawerSlot 按注册表渲染 BoardEventDrawer）、◆「去拍板」定位对话中的决策卡。
 * - 表格三态与「只看等你」过滤；board-no-waiting / board-empty 空态。
 * - CLI「绑定任务」：活跃 CLI 卡显示所属会话与阶段并可跳转；远端泳道归属传输通道卡（transport:<传输>）与远端算力池卡
 *   （<工具>@remote），不绑定节点 ID；本机锁定卡（安全策略）无任何入口。
 * - StageNav「等你 N」徽标（#nav-wait-badge）：快照计数 / orchestration 派生 / N = 0 隐藏。
 * - FA-01：渲染出的 SVG 与看板源码中没有颜色字面量。
 * - FA-06b：20 组 / 2,000 事件——派生模型 < 50 ms；jsdom 首帧提交给出稳健预算；悬停只重渲染详卡。
 *
 * IPC 经 vi.mock 替换 src/ipc/client 与 src/ipc/events（不引用开发态 mock 目录，G0）。
 */

import { Profiler, type ProfilerOnRenderCallback } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BoardEvent,
  BoardLane,
  BoardLaneRole,
  CliStatus,
  ConcurrencySeries,
  LaneSegment,
  NodeStatus,
  OrchestrationRunView,
  SessionSummary,
  ShapeCounts,
  ShapeType,
  WorkBoardSnapshot,
  WorkGroup,
} from '../../../ipc/types';
import { resetBoardStore, useBoardStore } from '../../../state/board';
import { resetChatStore, useChatStore } from '../../../state/chat';
import { remotePillId, resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { getDrawerPanel } from '../../../state/drawerRegistry';
import { POLICY_DENIED_REASON } from '../../../state/nodes';
import { resetOrchestrationStore, useOrchestrationStore } from '../../../state/orchestration';
import { readInitialWorkspace, useWorkspaceStore } from '../../../state/projects';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { DrawerSlot } from '../../layout/DrawerSlot';
import { StageNav } from '../../layout/StageNav';
import { BoardEventDrawer } from '../BoardEventDrawer';
import { WorkBoard } from '../WorkBoard';
import { resetBoardEventStore, useBoardEventStore } from '../boardEvents';
import { transportCardKey } from '../boardModel';
import {
  SHAPE_META,
  SHAPE_ORDER,
  buildCliBindings,
  buildGroupView,
  buildStepChart,
  dispatchLabel,
  eventAriaLabel,
  formatDuration,
  localizeBoardEvent,
  patternLabel,
  placeHoverCard,
  timeDomain,
} from '../timelineModel';

const hub = vi.hoisted(() => ({
  ipc: {
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
    cliProbe: vi.fn(),
    boardSnapshot: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', () => ({
  ipc: hub.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

vi.mock('../../../ipc/events', () => ({
  useIpcEvent: () => undefined,
}));

/* ───────────────────────── fixtures ───────────────────────── */

const T0 = Date.UTC(2026, 10, 29, 3, 0, 0);
/** 组时间域：from = T0，to = T0 + 9600 → end = T0 + 10000，横坐标 x = (t − T0) / 10（viewBox 0..1000）。 */
const TO = T0 + 9600;

const NO_COUNTS: ShapeCounts = { file: null, skill: null, mcp: null, tool: null, approval: null, subtask: null };

function series(points: Array<[number, number]>, extra: Partial<ConcurrencySeries> = {}): ConcurrencySeries {
  const pts = points.map(([dt, level]) => ({ t: T0 + dt, level }));
  return {
    points: pts,
    peak: pts.reduce((max, p) => Math.max(max, p.level), 0),
    serialMs: 0,
    parallelMs: 0,
    excludedUnrecorded: 0,
    ...extra,
  };
}

function seg(spanId: string, start: number, end: number | null, patch: Partial<LaneSegment> = {}): LaneSegment {
  return {
    spanId,
    state: 'done',
    queuedAt: T0 + start - 200,
    dispatchedAt: T0 + start - 100,
    startedAt: T0 + start,
    endedAt: end === null ? null : T0 + end,
    stepKind: null,
    caption: spanId,
    ...patch,
  };
}

function ev(id: string, shape: ShapeType, patch: Partial<BoardEvent> = {}): BoardEvent {
  return {
    id,
    shape,
    origin: shape === 'approval' ? 'orchestrator' : 'parser',
    title: `${SHAPE_META[shape].label}事件`,
    target: null,
    node: null,
    durationMs: null,
    tokensIn: null,
    tokensOut: null,
    occurredAt: T0 + 2000,
    spanId: null,
    sourceSeq: null,
    decisionId: null,
    detail: null,
    ...patch,
  };
}

const ROLE_DEFAULTS: Record<BoardLaneRole, Partial<BoardLane>> = {
  dispatcher: { alias: null, effort: null, node: null, runner: null },
  controller: { alias: 'hydrogen', effort: 'low', node: 'local', runner: 'local' },
  claude: { alias: 'opus', effort: 'xhigh', node: 'remote-mac-a', runner: 'ssh' },
  gemini: { alias: 'carbon', effort: 'high', node: 'local', runner: 'local' },
  codex: { alias: 'sol', effort: 'high', node: 'local', runner: 'local' },
};

function lane(key: string, role: BoardLaneRole, patch: Partial<BoardLane> = {}): BoardLane {
  return {
    key,
    role,
    alias: null,
    cliModel: null,
    effort: null,
    node: null,
    runner: null,
    state: 'done',
    segments: [],
    events: [],
    eventsTruncated: 0,
    counts: NO_COUNTS,
    ...ROLE_DEFAULTS[role],
    ...patch,
  };
}

function group(key: string, patch: Partial<WorkGroup> = {}): WorkGroup {
  return {
    key,
    projectId: 'p-1',
    sessionId: `s-${key}`,
    runId: null,
    title: `会话 ${key}`,
    state: 'done',
    pattern: 'serial',
    waitingCount: 0,
    from: T0,
    to: TO,
    concurrency: series([]),
    dispatches: [],
    lanes: [],
    ...patch,
  };
}

function snap(groups: WorkGroup[], patch: Partial<WorkBoardSnapshot> = {}): WorkBoardSnapshot {
  return {
    generatedAt: TO,
    groups,
    sessionConcurrency: series([]),
    waitingCount: groups.reduce((total, g) => total + g.waitingCount, 0),
    runningSessions: 0,
    truncatedGroups: 0,
    ...patch,
  };
}

/** 串行：单个 span [1000, 4000)。 */
const SERIAL = group('serial', {
  concurrency: series([[1000, 1], [4000, 0]]),
  lanes: [lane('L-serial', 'codex', { segments: [seg('sp-s', 1000, 4000)] })],
  dispatches: [{ fromSpanId: null, toSpanId: 'sp-s', at: T0 + 800, kind: 'single', label: '派出 · 单轮对话' }],
});

/** 首尾相接：A [1000, 3000) 结束的同一时刻 B 开始（扫描线先 −1 后 +1 → 并发 1，串行接力）。 */
const RELAY = group('relay', {
  runId: 'run-relay',
  state: 'completed',
  concurrency: series([[1000, 1], [5000, 0]]),
  lanes: [
    lane('L-relay-claude', 'claude', { segments: [seg('sp-ra', 1000, 3000, { stepKind: 'synthesis', caption: '' })] }),
    lane('L-relay-codex', 'codex', { segments: [seg('sp-rb', 3000, 5000, { caption: 'TC-01 · attempt 1' })] }),
  ],
  dispatches: [
    { fromSpanId: null, toSpanId: 'sp-ra', at: T0 + 900, kind: 'single', label: 'synthesis' },
    { fromSpanId: 'sp-ra', toSpanId: 'sp-rb', at: T0 + 3000, kind: 'relay', label: 'execution' },
  ],
});

/** 并行扇出 + 串行接力：A [1000, 5000) ∥ B [2000, 4000)，A 之后接力 C [6000, 8000)（派发时刻未记录）。 */
const MIXED = group('mixed', {
  runId: 'run-mixed',
  state: 'execution',
  pattern: 'mixed',
  concurrency: series([[1000, 1], [2000, 2], [4000, 1], [5000, 0], [6000, 1], [8000, 0]]),
  lanes: [
    lane('L-mixed-claude', 'claude', { segments: [seg('sp-ma', 1000, 5000, { stepKind: 'proposal', caption: '并行规划' })] }),
    lane('L-mixed-gemini', 'gemini', { segments: [seg('sp-mb', 2000, 4000, { stepKind: 'proposal', caption: '独立提案' })] }),
    lane('L-mixed-codex', 'codex', { segments: [seg('sp-mc', 6000, 8000, { caption: 'R3 第 2/2 轮 · 等你拍板' })] }),
  ],
  dispatches: [
    { fromSpanId: null, toSpanId: 'sp-ma', at: T0 + 900, kind: 'fanout', label: 'proposal' },
    { fromSpanId: null, toSpanId: 'sp-mb', at: T0 + 1500, kind: 'fanout', label: 'proposal' },
    { fromSpanId: 'sp-ma', toSpanId: 'sp-mc', at: null, kind: 'relay', label: 'execution' },
  ],
});

/** 6 种形状：字段三态（缺失 / 真实 0 / 正数）。 */
const SHAPES_GROUP = group('shapes', {
  runId: 'run-shapes',
  state: 'awaiting_decision',
  waitingCount: 1,
  concurrency: series([[1000, 1], [9600, 1]]),
  lanes: [
    lane('L-ctrl', 'dispatcher', {
      state: 'wait',
      events: [
        ev('e-approval', 'approval', {
          title: 'R3 达到 2/2 轮硬上限（待决策）',
          target: 'R3 熔断决策',
          decisionId: 'd-1',
          occurredAt: T0 + 9000,
          detail: '方案 A（流式直出）vs 方案 B（异步落盘）',
        }),
      ],
      counts: { ...NO_COUNTS, approval: 1, subtask: 0 },
    }),
    lane('L-shapes', 'codex', {
      state: 'run',
      eventsTruncated: 3,
      segments: [seg('sp-x', 1000, null, { state: 'running', caption: 'TC-01 · 执行中' })],
      events: [
        ev('e-file', 'file', {
          title: '实现流式导出服务后端',
          target: 'src/x.rs',
          node: 'local',
          durationMs: 6200,
          tokensIn: 0,
          tokensOut: 1234,
          occurredAt: T0 + 2000,
          detail: '+96 / -6 行',
        }),
        ev('e-mcp', 'mcp', { occurredAt: T0 + 3000 }),
        ev('e-skill', 'skill', { target: '/imagegen', durationMs: 310, occurredAt: T0 + 4000 }),
        ev('e-tool', 'tool', { target: 'cargo test', durationMs: 0, occurredAt: T0 + 5000 }),
        ev('e-subtask', 'subtask', { target: 'review_task_card', tokensIn: null, tokensOut: 0, occurredAt: T0 + 6000 }),
      ],
      counts: { file: 1, skill: 1, mcp: 1, tool: 1, approval: null, subtask: 1 },
    }),
  ],
  dispatches: [{ fromSpanId: null, toSpanId: 'sp-x', at: T0 + 900, kind: 'single', label: 'execution' }],
});

const CLI: CliStatus[] = [
  {
    executable: 'agy',
    display: 'Antigravity CLI',
    resolvedPath: 'D:\\bin\\agy.exe',
    programKind: 'exe',
    version: 'agy 1.2.3',
    state: 'ready',
    proxyEnv: 'present',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: T0,
    detail: null,
    localEnabled: true,
    disabledReason: null,
  },
  {
    executable: 'codex',
    display: 'OpenAI Codex CLI',
    resolvedPath: 'D:\\bin\\codex.exe',
    programKind: 'exe',
    version: 'codex-cli 0.171.0',
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 1,
    lastProbeAt: T0,
    detail: null,
    localEnabled: true,
    disabledReason: null,
  },
  {
    executable: 'claude',
    display: 'Claude Code CLI',
    resolvedPath: null,
    programKind: null,
    version: null,
    state: 'unknown',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: null,
    detail: '安全策略禁止本机运行：不探测、不调用',
    localEnabled: false,
    disabledReason: POLICY_DENIED_REASON,
  },
];

const NODES: NodeStatus[] = [
  {
    id: 'remote-mac-a',
    display: 'remote-mac-a',
    runner: 'ssh',
    enabled: true,
    online: true,
    agents: ['claude'],
    providers: ['anthropic'],
    runningSpans: 0,
    lastProbeAt: T0,
    detail: null,
  },
];

function session(id: string): SessionSummary {
  return {
    id,
    projectId: 'p-1',
    title: id,
    status: 'running',
    updatedAt: T0,
    lastReplyPreview: null,
    activeSpanCount: 1,
    lastErrorCode: null,
  };
}

function marker(shape: ShapeType): HTMLButtonElement {
  const el = document.querySelector<HTMLButtonElement>(`.ev-marker.ev-${shape}`);
  if (!el) throw new Error(`形状 ${shape} 的锚点未渲染`);
  return el;
}

function groupCard(key: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.wb-group-card[data-group="${key}"]`);
  if (!el) throw new Error(`组卡 ${key} 未渲染`);
  return el;
}

function field(card: HTMLElement, name: string): string {
  return card.querySelector(`[data-field="${name}"] .hc-v`)?.textContent ?? '';
}

function showBoard(snapshot: WorkBoardSnapshot, mode: 'timeline' | 'table' = 'timeline') {
  useBoardStore.setState({ snapshot, viewMode: mode });
  return render(<WorkBoard />);
}

beforeEach(() => {
  vi.clearAllMocks();
  hub.ipc.cliStatus.mockImplementation(() => Promise.resolve(CLI));
  hub.ipc.nodeStatus.mockImplementation(() => Promise.resolve(NODES));
  hub.ipc.cliProbe.mockImplementation(() => Promise.reject(new Error('看板不得调用 cli_probe')));
  hub.ipc.boardSnapshot.mockImplementation(() => Promise.resolve(snap([])));
  window.history.replaceState(null, '', '/');
  resetUiStore({ search: '', storage: null });
  resetBoardStore('');
  resetBoardEventStore();
  resetOrchestrationStore();
  resetCliStatusStore();
  resetChatStore();
  useWorkspaceStore.setState(readInitialWorkspace({ search: '', storage: null }));
});

afterEach(() => {
  cleanup();
  resetBoardEventStore();
});

/* ───────────────────────── 并发阶梯（纯函数 + 渲染） ───────────────────────── */

describe('并发阶梯面积图', () => {
  const domain = timeDomain(T0, TO);

  it('时间域：last 落在 96%，横坐标 = (t − from) / 10', () => {
    expect(domain).toEqual({ from: T0, last: TO, end: T0 + 10000 });
  });

  it('串行（单 span）：峰值 1、阶梯点与 path 逐字快照、摘要「峰值串行 1；串行 1 段；并行 0 段」', () => {
    const chart = buildStepChart(SERIAL.concurrency, domain);
    expect(chart.steps).toEqual([
      { x: 100, y: 35, level: 1 },
      { x: 400, y: 56, level: 0 },
    ]);
    expect(chart.line).toBe('M0 56H100V35H400V56H960');
    expect(chart.area).toBe('M0 56H100V35H400V56H960V56H0Z');
    expect(chart).toMatchObject({ peak: 1, peakX: 100, peakLabel: '串行 1 个', serialRuns: 1, parallelRuns: 0 });
    expect(chart.summary).toBe('峰值串行 1；串行 1 段；并行 0 段');
    expect(patternLabel(SERIAL)).toBe('串行（峰值同时 1 个）');
  });

  it('首尾相接（串行接力）：A 结束即 B 开始仍是并发 1，不判为并行 2', () => {
    const chart = buildStepChart(RELAY.concurrency, domain);
    expect(chart.steps.map((s) => s.level)).toEqual([1, 0]);
    expect(chart.line).toBe('M0 56H100V35H500V56H960');
    expect(chart).toMatchObject({ peak: 1, peakLabel: '串行 1 个', serialRuns: 1, parallelRuns: 0 });
    expect(patternLabel(RELAY)).toBe('串行接力（峰值同时 1 个）');
  });

  it('并行扇出：峰值 2，阶梯在 14（满刻度）', () => {
    const parallel = group('parallel', { pattern: 'parallel', concurrency: series([[1000, 2], [3000, 0]]) });
    const chart = buildStepChart(parallel.concurrency, domain);
    expect(chart.line).toBe('M0 56H100V14H300V56H960');
    expect(chart).toMatchObject({ peak: 2, peakX: 100, peakLabel: '并行同时 2 个', serialRuns: 0, parallelRuns: 1 });
    expect(chart.summary).toBe('峰值并行 2；串行 0 段；并行 1 段');
    expect(patternLabel(parallel)).toBe('并行扇出（峰值同时 2 个）');
  });

  it('并行 + 接力：串行 3 段、并行 1 段；未记录的 span 计入摘要', () => {
    const chart = buildStepChart(MIXED.concurrency, domain);
    expect(chart.line).toBe('M0 56H100V35H200V14H400V35H500V56H600V35H800V56H960');
    expect(chart.area).toBe(`${chart.line}V56H0Z`);
    expect(chart).toMatchObject({ peak: 2, peakX: 200, serialRuns: 3, parallelRuns: 1 });
    expect(chart.summary).toBe('峰值并行 2；串行 3 段；并行 1 段');
    expect(patternLabel(MIXED)).toBe('并行扇出 + 串行接力（峰值同时 2 个）');
    const withGap = buildStepChart({ ...MIXED.concurrency, excludedUnrecorded: 2 }, domain);
    expect(withGap.summary).toBe('峰值并行 2；串行 3 段；并行 1 段；2 个 span 时刻未记录（未计入）');
    expect(buildStepChart(series([]), domain)).toMatchObject({ line: 'M0 56H960', peak: 0, peakX: null, peakLabel: null });
  });

  it('渲染：SVG role="img" + 文字摘要；path 与模型一致；峰值标签、调度形态胶囊、「现在」快照线', () => {
    showBoard(snap([SERIAL, RELAY, MIXED]));
    const mixed = groupCard('mixed');
    const svg = within(mixed).getByRole('img', { name: '并发阶梯：峰值并行 2；串行 3 段；并行 1 段' });
    expect(svg.querySelector('path.wb-conc-line')?.getAttribute('d')).toBe(
      'M0 56H100V35H200V14H400V35H500V56H600V35H800V56H960',
    );
    expect(svg.querySelector('path.wb-conc-area')?.getAttribute('d')).toBe(
      'M0 56H100V35H200V14H400V35H500V56H600V35H800V56H960V56H0Z',
    );
    expect(svg.getAttribute('data-steps')).toBe('100,1 200,2 400,1 500,0 600,1 800,0');
    expect(svg.querySelector('line.wb-now-line')?.getAttribute('x1')).toBe('960');
    const peak = mixed.querySelector<HTMLElement>('[data-peak-label]') as HTMLElement;
    expect(peak.textContent).toBe('并行同时 2 个');
    expect(peak.style.left).toBe('20%');
    expect(mixed.querySelector('.wb-conc-pill')?.textContent).toBe('并行扇出 + 串行接力（峰值同时 2 个）');

    const relay = groupCard('relay');
    expect(within(relay).getByRole('img', { name: /并发阶梯：峰值串行 1；串行 1 段/ })).toBeTruthy();
    expect(relay.querySelector('[data-peak-label]')?.textContent).toBe('串行 1 个');
    expect(relay.querySelector('.wb-conc-pill')?.textContent).toBe('串行接力（峰值同时 1 个）');
    expect(groupCard('serial').querySelector('.wb-conc-pill')?.textContent).toBe('串行（峰值同时 1 个）');
  });

  it('派发胶囊：1 s 内同源 fanout 合并为「×2」；步骤种类映射中文；at = null 标「派发时刻未记录」', () => {
    expect(dispatchLabel({ label: 'proposal', kind: 'fanout' })).toBe('派出 · 独立提案');
    expect(dispatchLabel({ label: 'execution', kind: 'relay' })).toBe('串行接力 · 沙箱执行');
    expect(dispatchLabel({ label: '派出 · 单轮对话', kind: 'single' })).toBe('派出 · 单轮对话');
    expect(dispatchLabel({ label: 'Verifying', kind: 'fanout' })).toBe('派出 · 验证中');

    const view = buildGroupView(MIXED, TO);
    expect(view.capsules.map((c) => [c.label, c.x, c.count, c.unrecorded])).toEqual([
      ['派出 · 独立提案 ×2', 9, 2, false],
      ['串行接力 · 沙箱执行', 60, 1, true],
    ]);

    showBoard(snap([MIXED]));
    const capsules = within(groupCard('mixed')).getByRole('list', { name: '中控派发' });
    const items = within(capsules).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['派出 · 独立提案 ×2', '串行接力 · 沙箱执行 · 派发时刻未记录']);
    expect(items[1].className).toContain('is-unrecorded');
  });
});

/* ───────────────────────── 派发箭线与泳道 ───────────────────────── */

describe('派发箭线 overlay 与泳道', () => {
  it('父 segment 右端 → 子 segment 左端：relay 虚线、fanout 实线、at = null 虚线 +「未记录」', () => {
    const relayView = buildGroupView(RELAY, TO);
    expect(relayView.arrows.map((a) => [a.kind, a.d, a.unrecorded])).toEqual([
      ['single', 'M90 0V26H100', false],
      ['relay', 'M300 26H300V78H300', false],
    ]);
    expect(relayView.arrows[1].head).toBe('M293 74L300 78L293 82Z');

    const mixedView = buildGroupView(MIXED, TO);
    expect(mixedView.arrows.map((a) => [a.kind, a.d, a.unrecorded])).toEqual([
      ['fanout', 'M90 0V26H100', false],
      ['fanout', 'M150 0V78H200', false],
      ['relay', 'M500 26H550V130H600', true],
    ]);
    expect(mixedView.arrowSummary).toBe('派发箭线 3 条：扇出 2 · 接力 1 · 单派 0 · 派发时刻未记录 1');

    showBoard(snap([RELAY, MIXED]));
    const mixed = groupCard('mixed');
    const overlay = within(mixed).getByRole('img', { name: /派发箭线 3 条/ });
    expect(overlay.querySelectorAll('g.wb-dispatch.is-fanout')).toHaveLength(2);
    const unrecorded = overlay.querySelector('g.wb-dispatch.is-relay.is-unrecorded') as SVGGElement;
    expect(unrecorded.querySelector('path.wb-dispatch-path')?.getAttribute('d')).toBe('M500 26H550V130H600');
    expect(mixed.querySelector('.wb-dispatch-note[data-to="sp-mc"]')?.textContent).toBe('未记录');
    const relayGroup = groupCard('relay').querySelector('g.wb-dispatch.is-relay') as SVGGElement;
    expect(relayGroup.classList.contains('is-unrecorded')).toBe(false);
    expect(relayGroup.querySelector('path.wb-dispatch-path')?.getAttribute('d')).toBe('M300 26H300V78H300');
  });

  it('泳道：按角色一条（中控虚拟泳道置顶）；bar 状态 class 与 caption；缺失端点不补时刻', () => {
    const missingEnd = group('missing', {
      lanes: [
        lane('L-m', 'claude', {
          segments: [
            seg('sp-ok', 1000, 2000),
            seg('sp-noend', 3000, null, { state: 'failed', caption: '结束时刻缺失' }),
            seg('sp-q', 0, null, { state: 'queued', startedAt: null, caption: '排队中' }),
          ],
        }),
      ],
    });
    showBoard(snap([SHAPES_GROUP, missingEnd]));
    const shapes = groupCard('shapes');
    const rows = Array.from(shapes.querySelectorAll<HTMLElement>('.swim-row'));
    expect(rows.map((r) => r.dataset.role)).toEqual(['dispatcher', 'codex']);
    expect(rows[0].classList.contains('is-virtual')).toBe(true);
    expect(within(rows[0]).getByText('中控 Dispatcher')).toBeTruthy();
    expect(rows[0].querySelector('.swim-bar.virtual')?.textContent).toBe('中控托管 · 不计入并发');
    const running = rows[1].querySelector<HTMLElement>('.swim-bar[data-span="sp-x"]') as HTMLElement;
    expect(running.className).toBe('swim-bar run');
    expect(running.querySelector('.swim-bar-caption')?.textContent).toBe('TC-01 · 执行中');
    expect(running.style.left).toBe('10%');
    expect(running.style.width).toBe('86%'); // 运行中 → 右端取快照时刻（96%）

    const missing = groupCard('missing');
    const noEnd = missing.querySelector<HTMLElement>('.swim-bar[data-span="sp-noend"]') as HTMLElement;
    expect(noEnd.className).toBe('swim-bar err is-unknown');
    expect(noEnd.style.width).toBe('0.6%');
    expect(noEnd.title).toContain('结束未记录');
    expect(missing.querySelector('.swim-bar[data-span="sp-q"]')?.className).toBe('swim-bar queue');
    expect(missing.querySelector('.swim-bar[data-span="sp-ok"]')?.className).toBe('swim-bar done');
  });
});

/* ───────────────────────── 验证中（后端看板投影） ───────────────────────── */

/**
 * 按 telemetry/workboard.rs 的真实投影构造：任务卡进入验证中时，后端把其锚点执行 span 的泳道状态强制为 run、
 * segment caption 写死为 `Verifying`，并合成编排器 subtask 事件（id `verifying:<卡 id>`、title `Verifying`、
 * target 为任务卡号、spanId 指向锚点 span、occurredAt 取任务卡更新时间）。执行 span 本身已经结束（done）。
 */
const VERIFYING = group('verifying', {
  runId: 'run-verify',
  state: 'execution',
  concurrency: series([[1000, 1], [3000, 0]]),
  lanes: [
    lane('L-verify-ctrl', 'dispatcher', { state: 'run' }),
    lane('L-verify-codex', 'codex', {
      state: 'run',
      segments: [seg('sp-v', 1000, 3000, { state: 'done', stepKind: 'execution', caption: 'Verifying' })],
      events: [
        ev('verifying:card-1', 'subtask', {
          origin: 'orchestrator',
          title: 'Verifying',
          target: 'TC-01',
          node: 'local',
          spanId: 'sp-v',
          occurredAt: T0 + 3200,
        }),
      ],
      counts: { ...NO_COUNTS, subtask: 1 },
    }),
  ],
  dispatches: [{ fromSpanId: null, toSpanId: 'sp-v', at: T0 + 900, kind: 'single', label: 'execution' }],
});

describe('验证中 · 后端看板投影的自然中文', () => {
  it('派生模型：segment caption 与编排器 subtask 事件标题换成「验证中」，target 保留任务卡号；解析器事件不替换', () => {
    const view = buildGroupView(VERIFYING, TO);
    const codex = view.lanes.find((item) => item.key === 'L-verify-codex');
    if (!codex) throw new Error('验证中泳道未生成');
    expect(codex.segments[0].caption).toBe('验证中');
    expect(codex.segments[0].title.startsWith('验证中 · ')).toBe(true);
    expect(codex.summary).toBe('执行 泳道 · 在跑 · 1 个事件');
    expect(codex.events[0].event).toMatchObject({
      id: 'verifying:card-1',
      origin: 'orchestrator',
      shape: 'subtask',
      title: '验证中',
      target: 'TC-01',
      spanId: 'sp-v',
    });
    expect(codex.events[0].label).toBe('子任务 · TC-01 · 耗时未记录');
    // 只替换编排器合成的投影标题：解析器事件的标题是真实工具名，原样保留
    const parser = ev('tool-verifying', 'tool', { title: 'Verifying' });
    expect(localizeBoardEvent(parser)).toBe(parser);
    expect(localizeBoardEvent(ev('other', 'subtask', { origin: 'orchestrator', title: 'R2 审阅' })).title).toBe('R2 审阅');
  });

  it('界面：泳道 bar、悬停详卡与事件抽屉都显示「验证中」，不透出英文投影标题', () => {
    useWorkspaceStore.setState({ sessionsStatus: 'ready', sessions: [session('s-verifying')] });
    showBoard(snap([VERIFYING]));
    const card = groupCard('verifying');
    const row = card.querySelector<HTMLElement>('.swim-row[data-role="codex"]');
    if (!row) throw new Error('Codex 泳道未渲染');
    const bar = row.querySelector<HTMLElement>('.swim-bar[data-span="sp-v"]');
    if (!bar) throw new Error('验证中 segment 未渲染');
    expect(bar.querySelector('.swim-bar-caption')?.textContent).toBe('验证中');
    expect(bar.title).toContain('验证中');
    expect(marker('subtask').getAttribute('aria-label')).toBe('子任务 · TC-01 · 耗时未记录');

    fireEvent.mouseEnter(marker('subtask'));
    const tip = screen.getByRole('tooltip');
    expect(tip.querySelector('.hc-title')?.textContent).toBe('验证中');
    expect(field(tip, 'target')).toBe('TC-01');
    expect(tip.textContent).not.toContain('Verifying');
    fireEvent.mouseLeave(marker('subtask'));

    fireEvent.click(marker('subtask'));
    render(<DrawerSlot />);
    const drawer = document.querySelector<HTMLElement>('.wb-event-drawer');
    if (!drawer) throw new Error('事件抽屉未渲染');
    expect(drawer.querySelector('.wb-ed-event')?.textContent).toBe('验证中');
    expect(field(drawer, 'shape')).toBe('子任务 · 编排器合成');
    expect(drawer.textContent).not.toContain('Verifying');
    expect(card.outerHTML).not.toMatch(/Verifying/);
  });
});

/* ───────────────────────── 6 形状 · 悬停详卡 · 抽屉 ───────────────────────── */

describe('6 形状锚点 · 全局唯一悬停详卡', () => {
  it('锚点是可聚焦按钮，aria-label 形如「文件修改 · src/x.rs · 6.2 s」；缺失耗时写「耗时未记录」', () => {
    showBoard(snap([SHAPES_GROUP]));
    expect(marker('file').tagName).toBe('BUTTON');
    expect(marker('file').getAttribute('aria-label')).toBe('文件修改 · src/x.rs · 6.2 s');
    expect(marker('mcp').getAttribute('aria-label')).toBe('MCP 调用 · MCP 调用事件 · 耗时未记录');
    expect(marker('tool').getAttribute('aria-label')).toBe('其他工具 · cargo test · 0 ms');
    expect(eventAriaLabel(ev('x', 'skill', { target: null, durationMs: 1500 }))).toBe('Skill 调用 · Skill 调用事件 · 1.5 s');
    expect([formatDuration(0), formatDuration(142), formatDuration(6200), formatDuration(125_000)]).toEqual([
      '0 ms',
      '142 ms',
      '6.2 s',
      '2 m 05 s',
    ]);
    // roving tabindex：每条泳道只有第一个锚点在 Tab 序列中
    const lane = marker('file').closest('.swim-track') as HTMLElement;
    const inLane = Array.from(lane.querySelectorAll<HTMLButtonElement>('.ev-marker'));
    expect(inLane.map((b) => b.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    inLane[0].focus();
    fireEvent.keyDown(inLane[0], { key: 'ArrowRight' });
    expect(document.activeElement).toBe(inLane[1]);
    expect(inLane.map((b) => b.tabIndex)).toEqual([-1, 0, -1, -1, -1]);
    fireEvent.keyDown(inLane[1], { key: 'End' });
    expect(document.activeElement).toBe(inLane[4]);
  });

  it.each(SHAPE_ORDER)('%s：鼠标悬停与键盘聚焦都出现同一张详卡，离开 / 失焦即收起', (shape) => {
    showBoard(snap([SHAPES_GROUP]));
    const button = marker(shape);
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.mouseEnter(button);
    let card = screen.getByRole('tooltip');
    expect(card.id).toBe('wb-hover-card');
    expect(card.dataset.shape).toBe(shape);
    expect(card.dataset.via).toBe('pointer');
    expect(within(card).getByText(SHAPE_META[shape].label)).toBeTruthy();
    expect(document.body.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
    fireEvent.mouseLeave(button);
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.focus(button);
    card = screen.getByRole('tooltip');
    expect(card.dataset.via).toBe('focus');
    expect(card.dataset.shape).toBe(shape);
    expect(button.getAttribute('aria-describedby')).toBe('wb-hover-card');
    fireEvent.mouseLeave(button); // 鼠标路径不收起键盘打开的卡
    expect(screen.getByRole('tooltip')).toBeTruthy();
    fireEvent.blur(button);
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(button.hasAttribute('aria-describedby')).toBe(false);
  });

  it('字段三态：缺失 →「未记录」；真实 0 → 0；没有任何伪造的 0', () => {
    showBoard(snap([SHAPES_GROUP]));

    fireEvent.mouseEnter(marker('file'));
    let card = screen.getByRole('tooltip');
    expect(within(card).getByText('实现流式导出服务后端')).toBeTruthy();
    expect(field(card, 'target')).toBe('src/x.rs');
    expect(field(card, 'node')).toBe('local');
    expect(field(card, 'duration')).toBe('6.2 s');
    expect(card.querySelector('[data-token="in"]')?.textContent).toBe('输入 0');
    expect(card.querySelector('[data-token="out"]')?.textContent).toBe('输出 1,234');
    expect(within(card).getByText('+96 / -6 行')).toBeTruthy();
    expect(card.textContent).toContain('另有 3 个事件，见表格或原话');
    fireEvent.mouseLeave(marker('file'));

    fireEvent.mouseEnter(marker('mcp'));
    card = screen.getByRole('tooltip');
    for (const name of ['target', 'node', 'duration', 'tokens']) expect(field(card, name)).toBe('未记录');
    const values = Array.from(card.querySelectorAll('dd')).map((dd) => dd.textContent ?? '');
    expect(values.some((text) => /(^|\D)0(\D|$)/.test(text))).toBe(false);
    expect(card.querySelectorAll('[data-field] .unrecorded').length).toBe(4);
    fireEvent.mouseLeave(marker('mcp'));

    fireEvent.focus(marker('tool'));
    card = screen.getByRole('tooltip');
    expect(field(card, 'duration')).toBe('0 ms');
    expect(card.querySelector('[data-field="duration"] .unrecorded')).toBeNull();
    fireEvent.blur(marker('tool'));

    fireEvent.focus(marker('subtask'));
    card = screen.getByRole('tooltip');
    expect(field(card, 'tokens')).toBe('输入 未记录 · 输出 0');
    fireEvent.blur(marker('subtask'));
  });

  it('shows merged live command results and archived file/MCP metadata in the hover card and drawer', () => {
    const spanId = 'sp-x';
    const group = {
      ...SHAPES_GROUP,
      lanes: [
        lane('m3-tools', 'codex', { segments: [seg(spanId, 1000, null, { state: 'running' })], events: [
          ev('command', 'tool', { title: 'command_execution', spanId, sourceSeq: 1, occurredAt: T0 + 2200 }),
          ev('change', 'file', { title: 'file_change', occurredAt: T0 + 2400, detail: JSON.stringify({
            callId: 'change', result: { changes: [{ path: 'docs/output.md', kind: 'add' }, { path: 'docs/missing.md' }] },
          }) }),
          ev('remote-mcp', 'mcp', { title: 'mcp__windows_files__read_file', node: 'remote-mac-b', occurredAt: T0 + 2600 }),
        ] }),
      ],
    };
    useChatStore.getState().applyAgentEvent({
      spanId, sourceSeq: 1, event: { kind: 'toolCall', shape: 'tool', name: 'command_execution', callId: 'call', target: null,
        detail: { command: 'rg --files' } },
    });
    useChatStore.getState().applyAgentEvent({
      spanId, sourceSeq: 2, event: { kind: 'toolResult', callId: 'call', ok: true, durationMs: 0,
        detail: { exitCode: 0, output: 'README.md\n' + 'x'.repeat(5000) + 'outside-limit' } },
    });
    showBoard(snap([group]));
    fireEvent.mouseEnter(marker('tool'));
    const hover = screen.getByRole('tooltip').querySelector<HTMLElement>('[data-tool-detail]')!;
    expect(hover.textContent).toContain('rg --files');
    expect(within(hover).getByText('0')).toBeTruthy();
    expect(hover.querySelector('pre')?.textContent?.length).toBeLessThanOrEqual(161);
    fireEvent.click(marker('tool'));
    render(<DrawerSlot />);
    const findDetail = () => document.querySelector<HTMLElement>('.wb-event-drawer [data-tool-detail]')!;
    expect(findDetail().textContent).toContain('README.md');
    expect(findDetail().textContent).not.toContain('outside-limit');
    fireEvent.click(marker('file'));
    expect(findDetail().textContent).toContain('docs/output.md · add');
    expect(findDetail().textContent).toContain('docs/missing.md · 未记录');
    fireEvent.click(marker('mcp'));
    expect(within(findDetail()).getByText('windows_files')).toBeTruthy();
    expect(within(findDetail()).getByText('read_file')).toBeTruthy();
  });

  it('Esc 收起详卡；详卡按视口夹紧定位（右缘 / 下缘翻转）', () => {
    showBoard(snap([SHAPES_GROUP]));
    fireEvent.focus(marker('skill'));
    expect(screen.getByRole('tooltip')).toBeTruthy();
    fireEvent.keyDown(marker('skill'), { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();

    const viewport = { width: 1100, height: 700 };
    const size = { width: 312, height: 196 };
    expect(placeHoverCard({ left: 500, top: 100, right: 516, bottom: 116 }, size, viewport)).toEqual({
      left: 352,
      top: 126,
      placement: 'below',
    });
    expect(placeHoverCard({ left: 1090, top: 100, right: 1106, bottom: 116 }, size, viewport)).toMatchObject({
      left: 1100 - 312 - 12,
    });
    expect(placeHoverCard({ left: 0, top: 650, right: 16, bottom: 666 }, size, viewport)).toEqual({
      left: 12,
      top: 650 - 10 - 196,
      placement: 'above',
    });
  });

  it('点击打开 \'event\' 抽屉：事件检查展示完整元数据；◆「去拍板」切回对话并定位决策卡', async () => {
    expect(getDrawerPanel('event')).toBe(BoardEventDrawer);
    useWorkspaceStore.setState({ sessionsStatus: 'ready', sessions: [session('s-shapes')] });
    useUiStore.setState({ view: 'board' });
    showBoard(snap([SHAPES_GROUP]));

    fireEvent.click(marker('file'));
    expect(useUiStore.getState().drawer).toBe('event');
    expect(useBoardEventStore.getState().selected?.event.id).toBe('e-file');
    render(<DrawerSlot />);
    const drawer = document.querySelector<HTMLElement>('.wb-event-drawer') as HTMLElement;
    expect(within(drawer).getByRole('heading', { name: '文件修改 · 事件检查' })).toBeTruthy();
    expect(drawer.textContent).toContain('会话 shapes');
    expect(field(drawer, 'occurredAt')).not.toBe('');
    expect(field(drawer, 'sourceSeq')).toBe('未记录');
    expect(within(drawer).queryByRole('button', { name: /去拍板/ })).toBeNull();

    // 决策卡锚点（FE-02 DecisionCard 渲染 data-decision-id）
    const decisionCard = document.createElement('div');
    decisionCard.setAttribute('data-decision-id', 'd-1');
    document.body.append(decisionCard);

    fireEvent.click(marker('approval'));
    expect(useBoardEventStore.getState().selected?.event.id).toBe('e-approval');
    const approvalDrawer = document.querySelector<HTMLElement>('.wb-event-drawer') as HTMLElement;
    expect(within(approvalDrawer).getByRole('heading', { name: '决策卡 · 事件检查' })).toBeTruthy();
    expect(field(approvalDrawer, 'decisionId')).toBe('d-1');
    expect(field(approvalDrawer, 'shape')).toBe('决策卡 · 编排器合成');
    fireEvent.click(within(approvalDrawer).getByRole('button', { name: /去拍板/ }));
    expect(useUiStore.getState().view).toBe('chat');
    expect(useWorkspaceStore.getState().activeSessionId).toBe('s-shapes');
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(document.activeElement).toBe(decisionCard);
    decisionCard.remove();
  });

  it('抽屉未选中事件时显示空态（例如 ?drawer=event 冷启动）', () => {
    useUiStore.setState({ drawer: 'event' });
    render(<DrawerSlot />);
    expect(document.querySelector('[data-scene="board-event-empty"]')?.textContent).toContain('未选中事件');
  });
});

/* ───────────────────────── 表格 · 只看等你 · 空态 ───────────────────────── */

const TABLE_WAIT = group('t-wait', {
  runId: 'run-t',
  state: 'awaiting_decision',
  waitingCount: 1,
  title: '订单异步导出',
  lanes: [
    lane('T-claude', 'claude', { state: 'done', counts: { file: 3, skill: 0, mcp: null, tool: 1, approval: null, subtask: null } }),
    lane('T-ctrl', 'dispatcher', { state: 'wait', counts: { ...NO_COUNTS, approval: 1, subtask: 0 } }),
  ],
});
const TABLE_RUN = group('t-run', {
  title: '远端传输透传',
  lanes: [lane('T-codex', 'codex', { state: 'run', counts: { file: 0, skill: null, mcp: null, tool: 0, approval: null, subtask: null } })],
});

describe('表格视图 · 计数三态 · 只看等你', () => {
  it('列与计数三态：null →「未记录」；0 → 0；正数照常', () => {
    showBoard(snap([TABLE_WAIT, TABLE_RUN]), 'table');
    const table = screen.getByRole('table', { name: '会话任务表格 · board_snapshot' });
    expect(within(table).getAllByRole('columnheader').map((th) => th.textContent)).toEqual([
      '项目',
      '会话任务',
      '角色 / CLI',
      '状态',
      '调度形态',
      '■ 文件',
      '✦ Skill',
      '▲ MCP',
      '◆ 决策',
      '操作',
    ]);
    const cell = (laneKey: string, count: string): HTMLElement =>
      table.querySelector<HTMLElement>(`tr[data-lane="${laneKey}"] td[data-count="${count}"]`) as HTMLElement;
    expect(cell('T-claude', 'file').textContent).toBe('3');
    expect(cell('T-claude', 'skill').textContent).toBe('0');
    expect(cell('T-claude', 'skill').querySelector('.unrecorded')).toBeNull();
    expect(cell('T-claude', 'mcp').textContent).toBe('未记录');
    expect(cell('T-claude', 'mcp').querySelector('.unrecorded')).not.toBeNull();
    expect(cell('T-claude', 'approval').textContent).toBe('未记录');
    expect(cell('T-ctrl', 'approval').textContent).toBe('1');
    expect(cell('T-codex', 'file').textContent).toBe('0');
    // 行序：中控虚拟泳道在前
    expect(Array.from(table.querySelectorAll('tbody tr')).map((tr) => tr.getAttribute('data-lane'))).toEqual([
      'T-ctrl',
      'T-claude',
      'T-codex',
    ]);
    expect(within(table.querySelector('tr[data-lane="T-codex"]') as HTMLElement).getByText('在跑')).toBeTruthy();
  });

  it('「只看等你」只保留 waitingCount > 0 的组；时间轴 / 表格分段写入 store', () => {
    showBoard(snap([TABLE_WAIT, TABLE_RUN]), 'table');
    const toggle = screen.getByRole('button', { name: '只看等你' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect(useBoardStore.getState().onlyWaiting).toBe(true);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    const lanes = Array.from(document.querySelectorAll('tbody tr[data-lane]')).map((tr) => tr.getAttribute('data-group'));
    expect(new Set(lanes)).toEqual(new Set(['t-wait']));

    fireEvent.click(screen.getByRole('button', { name: '时间轴' }));
    expect(useBoardStore.getState().viewMode).toBe('timeline');
    expect(document.querySelectorAll('.wb-group-card')).toHaveLength(1);
    expect(groupCard('t-wait').querySelector('[data-wait-badge]')?.textContent).toBe('等你 1 件');
    expect(new URLSearchParams(window.location.search).get('boardView')).toBe('timeline');
    expect(new URLSearchParams(window.location.search).get('onlyWaiting')).toBe('1');
  });

  it('「只看等你」结果为空 → board-no-waiting；全看板无组 → board-empty（结构化占位，FE-06 挂插画）', () => {
    useBoardStore.setState({ onlyWaiting: true });
    showBoard(snap([TABLE_RUN]));
    const noWaiting = document.querySelector<HTMLElement>('[data-scene="board-no-waiting"]') as HTMLElement;
    expect(noWaiting).toBeTruthy();
    expect(noWaiting.querySelector('[data-illustration="board-no-waiting"]')).not.toBeNull();
    expect(document.querySelectorAll('.wb-group-card')).toHaveLength(0);
    fireEvent.click(within(noWaiting).getByRole('button', { name: '显示全部会话' }));
    expect(useBoardStore.getState().onlyWaiting).toBe(false);
    expect(document.querySelectorAll('.wb-group-card')).toHaveLength(1);
    cleanup();

    showBoard(snap([]));
    expect(document.querySelector('[data-scene="board-empty"]')).not.toBeNull();
    expect(document.querySelector('[data-scene="board-no-waiting"]')).toBeNull();
  });

  it('头部：截至 hh:mm:ss · 在跑 N 个会话 · 等你 N 件', () => {
    showBoard(snap([TABLE_WAIT], { runningSessions: 2 }));
    expect(document.querySelector('[data-stat="as-of"]')?.textContent).toMatch(/^截至 \d{2}:\d{2}:\d{2}$/);
    expect(document.querySelector('[data-stat="running-sessions"]')?.textContent).toBe('在跑2个会话');
    expect(document.querySelector('[data-stat="waiting"]')?.textContent).toBe('等你1件');
    expect(document.querySelector('[data-stat="waiting"]')?.className).toContain('warn');
    const legend = document.getElementById('el-legend') as HTMLElement;
    expect(within(legend).getByRole('list', { name: '事件形状' }).querySelectorAll('[data-shape]')).toHaveLength(6);
    // V1.1 M0：图例收敛为图标，文字说明在悬停提示（并保留读屏文字）
    const note = legend.querySelector('.leg-note') as HTMLElement;
    expect(note.getAttribute('title')).toBe('悬停形状看详情卡 · 缺失的数据显示为「—」（尚未记录）');
    // 锁定原因的原文不进入图例（策略锁定只以锁形图标 +「本机已禁用」提示）
    expect(legend.textContent).not.toContain(POLICY_DENIED_REASON);
    for (const label of ['在跑', '等你', '已跑完', '排队', '未记录']) {
      const item = within(within(legend).getByRole('list', { name: '状态条' })).getByText(label);
      expect(item.className).toBe('sr-only');
      expect(item.closest('[title]')?.getAttribute('title')).toBe(label);
    }
  });
});

/* ───────────────────────── CLI「绑定任务」 ───────────────────────── */

describe('CLI 状态矩阵 ·「绑定任务」', () => {
  it('活跃 CLI 卡显示所属会话与阶段，点击跳转；本机锁定卡（安全策略）无任何入口', () => {
    useCliStatusStore.setState({ status: 'ready', cli: CLI, nodes: NODES, cliError: null, nodesError: null });
    useWorkspaceStore.setState({ sessionsStatus: 'ready', sessions: [session('s-shapes')] });
    showBoard(snap([SHAPES_GROUP]));
    const codex = document.querySelector<HTMLElement>('[data-cli="codex"]') as HTMLElement;
    const bind = codex.querySelector<HTMLElement>('.wb-bind') as HTMLElement;
    expect(bind.dataset.bind).toBe('bound');
    const jump = within(bind).getByRole('button');
    expect(jump.textContent).toBe('会话 shapes · TC-01 · 执行中');
    fireEvent.click(jump);
    expect(useUiStore.getState().view).toBe('chat');
    expect(useWorkspaceStore.getState().activeSessionId).toBe('s-shapes');

    const agy = document.querySelector<HTMLElement>('[data-cli="agy"]') as HTMLElement;
    expect(agy.querySelector('.wb-bind')?.textContent).toBe('绑定任务当前无活跃任务');
    const claude = document.querySelector<HTMLElement>('[data-cli="claude"]') as HTMLElement;
    expect(claude.getAttribute('data-locked')).toBe('true');
    expect(within(claude).getByText(/已禁用 · 安全策略/)).toBeTruthy(); // isPolicyLockReason：原因原文不直接呈现
    expect(claude.textContent).not.toContain(POLICY_DENIED_REASON);
    expect(claude.querySelector('.wb-bind')).toBeNull();
    expect(within(claude).queryAllByRole('button')).toHaveLength(0);
  });

  it('远端泳道绑定到传输通道卡与远端算力池卡（describeRemoteTransports / remotePill），不注入写死的通道', () => {
    useCliStatusStore.setState({ status: 'ready', cli: CLI, nodes: NODES, cliError: null, nodesError: null });
    showBoard(
      snap([
        group('remote', {
          lanes: [lane('R', 'claude', { segments: [seg('sp-r', 1000, null, { state: 'running', caption: '远端综合' })] })],
        }),
      ]),
    );
    // 本机执行器行（buildLocalExecutorRows）剔除远端传输；传输卡 key = transport:<传输>，算力池卡 key = <工具>@remote
    const keys = Array.from(document.querySelectorAll<HTMLElement>('.wb-cli-card')).map((el) => el.dataset.cli);
    expect(keys).toEqual(['agy', 'codex', 'claude', transportCardKey('ssh'), remotePillId('claude')]);
    for (const key of ['transport:ssh', 'claude@remote']) {
      const bind = document.querySelector<HTMLElement>(`[data-cli="${key}"] .wb-bind`) as HTMLElement;
      expect(bind.dataset.bind).toBe('bound');
      expect(within(bind).getByRole('button').textContent).toBe('会话 remote · 远端综合');
    }
    // 远端泳道不归属本机锁定的 claude 卡
    expect(document.querySelector('[data-cli="claude"] .wb-bind')).toBeNull();
  });

  it('快照未就绪 →「未记录」（不写「无任务」）；按角色默认执行器归属', () => {
    useCliStatusStore.setState({ status: 'ready', cli: CLI, nodes: NODES, cliError: null, nodesError: null });
    render(<WorkBoard />);
    const agy = document.querySelector<HTMLElement>('[data-cli="agy"] .wb-bind') as HTMLElement;
    expect(agy.dataset.bind).toBe('unknown');
    expect(agy.querySelector('.unrecorded')?.textContent).toBe('—');
    expect(agy.querySelector('.unrecorded')?.getAttribute('title')).toContain('尚未记录');

    const bindings = buildCliBindings([MIXED, SHAPES_GROUP]);
    expect(bindings?.get('codex')?.stage).toBe('TC-01 · 执行中');
    expect(bindings?.has('agy')).toBe(false);
    expect(buildCliBindings(null)).toBeNull();
    const remote = buildCliBindings([
      group('remote', {
        lanes: [lane('R', 'claude', { segments: [seg('sp-r', 1000, null, { state: 'waiting_user', caption: '等你回答' })] })],
      }),
    ]);
    // 远端泳道（runner = ssh）→ 传输通道卡 transport:ssh + 远端算力池卡 claude@remote（不限定节点 ID）
    expect(transportCardKey('ssh')).toBe('transport:ssh');
    expect(remotePillId('claude')).toBe('claude@remote');
    expect(remote?.get('transport:ssh')?.state).toBe('waiting_user');
    expect(remote?.get('claude@remote')?.stage).toBe('等你回答');
    expect(remote?.has('claude')).toBe(false);
  });
});

/* ───────────────────────── StageNav「等你 N」 ───────────────────────── */

describe('StageNav · 等你 N 徽标（#nav-wait-badge）', () => {
  it('快照计数 > 0 时显示在「工作看板」标签内；0 时隐藏；快照未读时按 pending 决策卡轻量派生', () => {
    render(<StageNav />);
    const boardTab = screen.getByRole('tab', { name: /工作看板/ });
    expect(document.getElementById('nav-wait-badge')).toBeNull();

    act(() => useBoardStore.setState({ snapshot: snap([], { waitingCount: 3 }) }));
    const badge = document.getElementById('nav-wait-badge') as HTMLElement;
    expect(badge.textContent).toBe('等你 3');
    expect(boardTab.contains(badge)).toBe(true);
    expect(badge.className).toBe('nav-count');
    expect(screen.getAllByRole('tab')).toHaveLength(3);

    act(() => useBoardStore.setState({ snapshot: snap([], { waitingCount: 0 }) }));
    expect(document.getElementById('nav-wait-badge')).toBeNull();

    act(() => {
      useBoardStore.setState({ snapshot: null });
      useOrchestrationStore.setState({
        runs: {
          r1: { id: 'r1', decisions: [{ state: 'pending' }, { state: 'resolved' }] } as unknown as OrchestrationRunView,
        },
      });
    });
    expect(document.getElementById('nav-wait-badge')?.textContent).toBe('等你 1');
  });
});

/* ───────────────────────── FA-01 颜色字面量 ───────────────────────── */

// 用字符串拼接构造模式，避免本测试源码自身被 fe-lint-tokens 当成颜色字面量（与 topology-canvas.test.tsx 同口径）
const HEX_LITERAL = new RegExp('#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![0-9a-z_-])', 'i');
const FUNC_LITERAL = new RegExp('\\b(?:rg' + 'ba?|hs' + 'la?)\\s*\\(', 'i');

function hasColorLiteral(text: string): boolean {
  return HEX_LITERAL.test(text) || FUNC_LITERAL.test(text);
}

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
  readdirSync(path: string): string[];
}
interface NodePath {
  resolve(...paths: string[]): string;
  join(...paths: string[]): string;
  basename(p: string): string;
}

/**
 * tsconfig 只加载 vite/client 类型（不引入 @types/node），因此 node 内置模块以非字面量说明符动态导入
 * （与 topology-canvas.test.tsx 相同；vitest 运行在 Node 中，可直接加载内置模块）。
 */
async function loadNodeFs(): Promise<{ fs: NodeFs; path: NodePath }> {
  const fsSpec = 'node:fs';
  const pathSpec = 'node:path';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const path = (await import(/* @vite-ignore */ pathSpec)) as NodePath;
  return { fs, path };
}

describe('FA-01 · 无颜色字面量', () => {
  it('自检：检测模式能识别颜色字面量，且不误判 id 选择器与 color-mix', () => {
    expect(hasColorLiteral('fill: #' + 'fff;')).toBe(true);
    expect(hasColorLiteral('stroke: ' + 'rg' + 'b(0 0 0)')).toBe(true);
    expect(hasColorLiteral('fill: color-mix(in srgb, var(--st-run) 12%, transparent)')).toBe(false);
    expect(hasColorLiteral('#el-legend #nav-wait-badge #wb-hover-card')).toBe(false);
  });

  it('渲染出的 SVG（阶梯图 / 箭线 / 形状 / 图例 / 详卡）只有几何属性与 class', () => {
    showBoard(snap([SERIAL, RELAY, MIXED, SHAPES_GROUP]));
    fireEvent.mouseEnter(marker('approval'));
    const svgs = Array.from(document.querySelectorAll('svg'));
    expect(svgs.length).toBeGreaterThan(20);
    for (const svg of svgs) {
      for (const el of [svg, ...Array.from(svg.querySelectorAll('*'))]) {
        for (const attr of Array.from(el.attributes)) {
          const text = `${el.tagName}[${attr.name}]=${attr.value}`;
          expect(hasColorLiteral(text), text).toBe(false);
        }
      }
    }
    const boardSvgs = document.querySelectorAll('.wb-conc-svg, .wb-dispatch-svg, .ev-glyph');
    for (const svg of Array.from(boardSvgs)) {
      for (const el of [svg, ...Array.from(svg.querySelectorAll('*'))]) {
        expect(el.getAttribute('fill')).toBeNull();
        expect(el.getAttribute('stroke')).toBeNull();
        expect(el.getAttribute('style') ?? '').not.toMatch(/color|fill|stroke/);
      }
    }
  });

  it('看板源码、board.css 与 StageNav.tsx 中没有十六进制 / 颜色函数字面量', async () => {
    const { fs, path } = await loadNodeFs();
    const boardDir = path.resolve('src/components/board');
    const files = [
      ...fs
        .readdirSync(boardDir)
        .filter((name) => /\.(ts|tsx)$/.test(name))
        .map((name) => path.join(boardDir, name)),
      path.resolve('src/styles/board.css'),
      path.resolve('src/components/layout/StageNav.tsx'),
    ];
    expect(files.length).toBeGreaterThanOrEqual(10);
    const offenders = files.flatMap((filePath) => {
      const source = fs.readFileSync(filePath, 'utf8');
      expect(source.length).toBeGreaterThan(500); // 防止读到空内容而误判通过
      return source
        .split(/\r?\n/)
        .map((text, index) => ({ file: path.basename(filePath), line: index + 1, text }))
        .filter(({ text }) => hasColorLiteral(text));
    });
    expect(offenders).toEqual([]);
  });
});

/* ───────────────────────── FA-06b 性能 ───────────────────────── */

/**
 * jsdom 首帧渲染的稳健上限：真实浏览器（WebView2）的目标是首帧提交 < 50 ms（FA-06b，由 VER-FE 用 React Profiler 实测）；
 * jsdom 的 DOM 实现比浏览器慢一到两个数量级（2,000 个按钮 + 内联 SVG 约 6,000 个节点），这里只做防退化的数量级守卫。
 * 严格的 < 50 ms 断言落在与 DOM 无关的派生模型上（buildGroupView）。
 */
const JSDOM_FIRST_COMMIT_BUDGET_MS = 3000;
/** jsdom 中一次悬停的提交上限（浏览器目标 < 16 ms）；悬停只重渲染详卡，实际远低于此值。 */
const JSDOM_HOVER_COMMIT_BUDGET_MS = 80;

function bigSnapshot(): WorkBoardSnapshot {
  const roles: BoardLaneRole[] = ['controller', 'claude', 'gemini', 'codex', 'codex'];
  const groups = Array.from({ length: 20 }, (_, g) =>
    group(`g${g}`, {
      runId: `run-${g}`,
      pattern: 'mixed',
      waitingCount: g % 3 === 0 ? 1 : 0,
      concurrency: series([[0, 1], [1000, 2], [4000, 3], [7000, 1], [8000, 0]]),
      lanes: roles.map((role, l) =>
        lane(`g${g}-l${l}`, role, {
          state: l === 4 ? 'run' : 'done',
          segments: [seg(`g${g}-s${l}`, l * 1000, l === 4 ? null : l * 1000 + 3000, l === 4 ? { state: 'running' } : {})],
          events: Array.from({ length: 20 }, (__, e) =>
            ev(`g${g}-l${l}-e${e}`, SHAPE_ORDER[e % 6], {
              occurredAt: T0 + e * 400 + l * 7,
              durationMs: e % 4 === 0 ? null : e * 10,
              tokensIn: e % 5 === 0 ? 0 : null,
              target: `src/file-${e}.rs`,
            }),
          ),
        }),
      ),
      dispatches: roles.map((_, l) => ({
        fromSpanId: l === 0 ? null : `g${g}-s${l - 1}`,
        toSpanId: `g${g}-s${l}`,
        at: l === 3 ? null : T0 + l * 1000,
        kind: l < 2 ? ('fanout' as const) : ('relay' as const),
        label: 'execution',
      })),
    }),
  );
  return snap(groups);
}

describe('FA-06b · 20 组 / 2,000 事件', () => {
  it('派生模型 < 50 ms；首帧渲染全部 2,000 个锚点；悬停只重渲染详卡', () => {
    const snapshot = bigSnapshot();
    const started = performance.now();
    const views = snapshot.groups.map((g) => buildGroupView(g, snapshot.generatedAt));
    const modelMs = performance.now() - started;
    expect(views.reduce((total, view) => total + view.eventCount, 0)).toBe(2000);
    expect(modelMs).toBeLessThan(50);

    const commits: Array<{ phase: string; duration: number }> = [];
    const onRender: ProfilerOnRenderCallback = (_id, phase, actualDuration) => {
      commits.push({ phase, duration: actualDuration });
    };
    useBoardStore.setState({ snapshot, viewMode: 'timeline' });
    const mountStarted = performance.now();
    render(
      <Profiler id="work-board" onRender={onRender}>
        <WorkBoard />
      </Profiler>,
    );
    const mountWallMs = performance.now() - mountStarted;
    expect(document.querySelectorAll('.wb-group-card')).toHaveLength(20);
    expect(document.querySelectorAll('.ev-marker')).toHaveLength(2000);
    expect(commits[0]?.phase).toBe('mount');
    expect(commits[0].duration).toBeLessThan(JSDOM_FIRST_COMMIT_BUDGET_MS);
    expect(mountWallMs).toBeLessThan(JSDOM_FIRST_COMMIT_BUDGET_MS * 2);

    commits.length = 0;
    const target = document.querySelectorAll<HTMLButtonElement>('.ev-marker')[1234];
    fireEvent.mouseEnter(target);
    // 大 DOM 上不用 getByRole（逐元素计算可访问角色很慢，与被测性能无关），直接按详卡 id 取
    expect(document.getElementById('wb-hover-card')?.dataset.eventId).toBe(target.dataset.eventId);
    const hoverMs = commits.reduce((total, commit) => total + commit.duration, 0);
    expect(commits.length).toBeGreaterThan(0);
    expect(commits.every((commit) => commit.phase !== 'mount')).toBe(true);
    expect(hoverMs).toBeLessThan(JSDOM_HOVER_COMMIT_BUDGET_MS);
    fireEvent.mouseLeave(target);
    expect(document.getElementById('wb-hover-card')).toBeNull();
  }, 30_000);
});
