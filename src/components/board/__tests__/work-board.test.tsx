/**
 * FE-08 WorkBoard 组件与派生模型测试（CP §8.3 FE-08 / §8.4 · 定稿 §9.1 FE-08）。
 *
 * 覆盖：
 * - CLI 状态矩阵：agy · codex · claude（U-01 锁定卡，无任何启用 / 探测入口，活跃 span 与探活「不适用」）· mac-bridge ·
 *   Claude@mac-1；本机 / 远端活跃 span 合计（锁定的 claude 不计入）。
 * - 节点状态矩阵：启用态 / 在线状态 / 支持 Agent / 传输 runner / 活跃 span / 最近探活；online = null 与 lastProbeAt = null
 *   显示「未记录」，真实 0 显示 0。
 * - 缺失数据：cli_status / node_status / session_list 未就绪时显示读取中 /「未记录」，绝不以 0 代替。
 * - 当前会话活跃 span：状态点映射（running → run pulse、waiting_user → warn）与 parserCaps 三态计数。
 * - 时间轴区域（M2-FE-04 起）：快照无任何组时渲染结构化空态 `data-scene="board-empty"`（不绘制任何泳道数据），
 *   返回对话 / 打开算力池复检回调与缺省动作；完整时间轴 / 表格 / 悬停卡见 m2-board.test.tsx。
 * - 刷新快照只读重读 cli_status + node_status（+ board_snapshot），不调用 cli_probe；boot 就绪时自动读取。
 * - MainStage：`?stage=board` → WorkBoard，`?stage=canvas` → TopologyCanvas。
 *
 * IPC 经 vi.mock 替换 src/ipc/client 与 src/ipc/events（不引用开发态 mock 目录，G0）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../../ipc/errors';
import type {
  CliStatus,
  NodeStatus,
  ParserCapabilities,
  SessionSummary,
  SpanState,
  SpanView,
  TurnView,
  WorkBoardSnapshot,
} from '../../../ipc/types';
import { resetBoardStore, useBoardStore } from '../../../state/board';
import { resetChatStore, useChatStore, type SpanLive } from '../../../state/chat';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { readInitialWorkspace, useWorkspaceStore } from '../../../state/projects';
import { ShellContext, type ShellContextValue } from '../../../state/shell';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { MainStage } from '../../layout/MainStage';
import { WorkBoard } from '../WorkBoard';
import {
  buildActiveSpanRows,
  buildCliCards,
  buildNodeRows,
  computeActiveSpanStats,
  spanDotClass,
} from '../boardModel';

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

const T = Date.UTC(2026, 10, 25, 3, 0, 0);

function cliRow(patch: Partial<CliStatus> & Pick<CliStatus, 'executable'>): CliStatus {
  return {
    display: patch.executable,
    resolvedPath: `D:\\bin\\${patch.executable}.exe`,
    programKind: 'exe',
    version: `${patch.executable} 1.0`,
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: T,
    detail: null,
    localEnabled: true,
    disabledReason: null,
    ...patch,
  };
}

const CLI: CliStatus[] = [
  cliRow({ executable: 'agy', display: 'Antigravity CLI', version: 'agy 1.2.3', proxyEnv: 'present' }),
  cliRow({ executable: 'codex', display: 'OpenAI Codex CLI', version: 'codex-cli 0.171.0', runningSpans: 2 }),
  cliRow({
    executable: 'claude',
    display: 'Claude Code CLI',
    resolvedPath: null,
    programKind: null,
    version: null,
    state: 'unknown',
    lastProbeAt: null,
    detail: 'U-01：本机禁用',
    localEnabled: false,
    disabledReason: 'U-01',
  }),
  cliRow({ executable: 'mac-bridge', display: 'sync-console mac-bridge', version: 'node v24.18.0' }),
];

const NODES: NodeStatus[] = [
  {
    id: 'local-win',
    display: 'Local Win',
    runner: 'local',
    enabled: true,
    online: true,
    agents: ['agy', 'codex'],
    providers: ['google', 'openai'],
    runningSpans: 2,
    lastProbeAt: T,
    detail: null,
  },
  {
    id: 'mac-1',
    display: 'mac-1',
    runner: 'mac-bridge',
    enabled: true,
    online: true,
    agents: ['claude'],
    providers: ['anthropic'],
    runningSpans: 0,
    lastProbeAt: T,
    detail: 'nodes list --json：mac-1 在线',
  },
  {
    id: 'mac-2',
    display: 'mac-2',
    runner: 'mac-bridge',
    enabled: false,
    online: null,
    agents: [],
    providers: ['anthropic', 'google', 'openai'],
    runningSpans: 0,
    lastProbeAt: null,
    detail: 'M3 启用',
  },
];

function session(id: string, status: SessionSummary['status'], activeSpanCount: number): SessionSummary {
  return {
    id,
    projectId: 'p-1',
    title: id,
    status,
    updatedAt: T,
    lastReplyPreview: null,
    activeSpanCount,
    lastErrorCode: null,
  };
}

const CAPS: ParserCapabilities = { file: true, mcp: false, skill: true, usage: false, duration: true };

function span(id: string, state: SpanState, patch: Partial<SpanView> = {}): SpanView {
  return {
    id,
    sessionId: 's-1',
    turnId: 't-1',
    parentSpanId: null,
    role: 'controller',
    provider: 'google',
    executable: 'agy',
    modelAlias: 'hydrogen',
    cliModel: 'gemini-4-hydrogen-low',
    effort: 'low',
    execNode: 'local-win',
    runner: 'local',
    state,
    queuedAt: T,
    startedAt: T,
    endedAt: null,
    exitCode: null,
    errorCode: null,
    errorMessage: null,
    finalText: null,
    transcriptLines: 12,
    transcriptSha256: null,
    parserCaps: CAPS,
    remoteTaskId: null,
    remoteState: null,
    rev: 1,
    ...patch,
  };
}

function liveRecord(shapes: Array<'file' | 'mcp' | 'skill' | 'tool'>, tickLines = 0): SpanLive {
  return {
    text: '',
    toolEvents: shapes.map((shape, i) => ({
      key: `k-${i}`,
      sourceSeq: i,
      callId: null,
      shape,
      name: shape,
      target: null,
      status: 'ok' as const,
      durationMs: null,
    })),
    usage: null,
    resultDurationMs: null,
    lastSourceSeq: shapes.length,
    tickLastSeq: tickLines,
    tickLines,
  };
}

const READY_SHELL: ShellContextValue = {
  boot: {
    phase: 'ready',
    info: { version: 't', ipcVersion: 1, dataDir: '', dbPath: '', aliasesPath: '', platform: 'test' },
    hints: null,
    settings: null,
    settingsError: null,
  },
  mode: 'mock',
  firstPaint: null,
  readyError: null,
  fonts: 'loaded',
  retryBoot: () => undefined,
};

/** M2：没有任何组的看板快照（board_snapshot 真实返回的「空」，不是缺失）。 */
const EMPTY_SNAPSHOT: WorkBoardSnapshot = {
  generatedAt: T,
  groups: [],
  sessionConcurrency: { points: [], peak: 0, serialMs: 0, parallelMs: 0, excludedUnrecorded: 0 },
  waitingCount: 0,
  runningSessions: 0,
  truncatedGroups: 0,
};

function seedStatus(): void {
  useCliStatusStore.setState({ status: 'ready', cli: CLI, nodes: NODES, cliError: null, nodesError: null });
}

function card(key: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-cli="${key}"]`);
  if (!el) throw new Error(`CLI 卡片 ${key} 未渲染`);
  return el;
}

function nodeRow(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`tr[data-node="${id}"]`);
  if (!el) throw new Error(`节点行 ${id} 未渲染`);
  return el;
}

function footValue(el: HTMLElement, label: string): string {
  const term = within(el).getByText(label, { selector: 'dt' });
  return term.nextElementSibling?.textContent ?? '';
}

beforeEach(() => {
  vi.clearAllMocks();
  hub.ipc.cliStatus.mockImplementation(() => Promise.resolve(CLI));
  hub.ipc.nodeStatus.mockImplementation(() => Promise.resolve(NODES));
  hub.ipc.cliProbe.mockImplementation(() => Promise.reject(new Error('看板不得调用 cli_probe')));
  hub.ipc.boardSnapshot.mockImplementation(() => Promise.resolve(EMPTY_SNAPSHOT));
  window.history.replaceState(null, '', '/');
  resetUiStore({ search: '', storage: null });
  resetBoardStore('');
  resetCliStatusStore();
  resetChatStore();
  useWorkspaceStore.setState(readInitialWorkspace({ search: '', storage: null }));
});

afterEach(() => {
  cleanup();
});

/* ───────────────────────── 组件 ───────────────────────── */

describe('WorkBoard · CLI 状态矩阵', () => {
  it('五张读数卡：agy · codex · claude（U-01 锁定）· mac-bridge · Claude@mac-1', () => {
    seedStatus();
    render(<WorkBoard />);
    expect(screen.getByRole('heading', { level: 1, name: '工作看板' })).toBeTruthy();
    const matrix = screen.getByRole('list', { name: 'CLI 状态读数' });
    const keys = within(matrix)
      .getAllByRole('listitem')
      .map((item) => item.getAttribute('data-cli'));
    expect(keys).toEqual(['agy', 'codex', 'claude', 'mac-bridge', 'claude@mac-1']);

    const agy = card('agy');
    expect(within(agy).getByText('就绪')).toBeTruthy();
    expect(within(agy).getByText('agy 1.2.3')).toBeTruthy();
    expect(footValue(agy, '活跃 span')).toBe('0'); // 真实零值
    expect(footValue(agy, '最近探活')).not.toBe('未记录');

    expect(within(card('codex')).getByText('运行 2')).toBeTruthy();
    expect(footValue(card('codex'), '活跃 span')).toBe('2');

    const bridge = card('mac-bridge');
    expect(within(bridge).getByText('node v24.18.0')).toBeTruthy();
    expect(within(bridge).getByText('远端节点 1/1 在线')).toBeTruthy();

    const remote = card('claude@mac-1');
    expect(within(remote).getByText('Claude@mac-1')).toBeTruthy();
    expect(within(remote).getByText('在线')).toBeTruthy();
    expect(within(remote).getByText('Claude 角色 · via mac-bridge')).toBeTruthy();

    const meta = document.querySelector('[data-stat="executor-spans"]');
    expect(meta?.textContent).toContain('本机 2');
    expect(meta?.textContent).toContain('远端 0');
  });

  it('U-01：本机 claude 只显示锁定卡——无按钮 / 开关，活跃 span 与探活为「不适用 / 不探测」', () => {
    // 纵深防御：即使 cli_status 被篡改为 localEnabled = true、state = ready，claude 仍然锁定
    useCliStatusStore.setState({
      status: 'ready',
      cli: CLI.map(
        (row): CliStatus =>
          row.executable === 'claude' ? { ...row, localEnabled: true, state: 'ready', runningSpans: 3 } : row,
      ),
      nodes: NODES,
    });
    render(<WorkBoard />);
    const claude = card('claude');
    expect(claude.getAttribute('data-locked')).toBe('true');
    expect(within(claude).getByText(/已禁用 · U-01/)).toBeTruthy();
    expect(within(claude).getByText('不探测 · 不调用')).toBeTruthy();
    expect(footValue(claude, '活跃 span')).toBe('不适用');
    expect(footValue(claude, '最近探活')).toBe('不探测');
    expect(within(claude).queryAllByRole('button')).toHaveLength(0);
    expect(within(claude).queryAllByRole('switch')).toHaveLength(0);
    expect(within(claude).queryAllByRole('checkbox')).toHaveLength(0);
    // 锁定行的 runningSpans 不计入本机合计（codex 2 + agy 0）
    expect(document.querySelector('[data-stat="executor-spans"]')?.textContent).toContain('本机 2');
    // 整个看板没有任何「启用」类入口
    expect(screen.queryByRole('button', { name: /启用/ })).toBeNull();
  });

  it('数据未就绪：固定槽位显示「读取中…」，活跃 span / 探活为「—」（悬停「尚未记录」）而不是 0；失败时给出可重试的只读错误卡', () => {
    render(<WorkBoard />);
    const agy = card('agy');
    expect(within(agy).getByText('读取中…')).toBeTruthy();
    expect(footValue(agy, '活跃 span')).toBe('—');
    expect(footValue(agy, '最近探活')).toBe('—');
    expect(agy.querySelector('.wb-card-foot .unrecorded.is-dash')?.getAttribute('title')).toContain('尚未记录');
    expect(footValue(card('claude@mac-1'), '活跃 span')).toBe('—');
    expect(within(card('claude')).getByText(/已禁用 · U-01/)).toBeTruthy(); // 本机禁用显示不依赖数据
    expect(screen.getByText('正在读取设备状态…')).toBeTruthy();
    const meta = document.querySelector('[data-stat="executor-spans"]');
    expect(meta?.textContent).toBe('活跃 span · 本机 — · 远端 —');
    cleanup();

    useCliStatusStore.setState({
      status: 'ready',
      cli: null,
      nodes: null,
      cliError: new AppError('DB_ERROR', 'cli_status 读取失败'),
      nodesError: new AppError('DB_ERROR', 'node_status 读取失败'),
    });
    render(<WorkBoard />);
    expect(within(card('agy')).getByText('状态未知')).toBeTruthy();
    expect(screen.getAllByRole('alert').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole('table', { name: /设备状态矩阵/ })).toBeNull();
  });
});

describe('WorkBoard · 节点状态矩阵', () => {
  it('列：节点 / 启用态 / 在线状态 / 支持 Agent / 传输 runner / 活跃 span / 最近探活', () => {
    seedStatus();
    render(<WorkBoard />);
    const table = screen.getByRole('table', { name: '设备状态矩阵' });
    const headers = within(table)
      .getAllByRole('columnheader')
      .map((th) => th.textContent);
    expect(headers).toEqual(['节点', '启用态', '在线状态', '支持 Agent', '传输 runner', '活跃 span', '最近探活']);
    expect(within(table).getAllByRole('row')).toHaveLength(1 + NODES.length);

    const mac1 = nodeRow('mac-1');
    expect(within(mac1).getByText('已启用')).toBeTruthy();
    expect(within(mac1).getByText('在线')).toBeTruthy();
    expect(within(mac1).getByRole('listitem').textContent).toBe('claude');
    expect(within(mac1).getByText('mac-bridge')).toBeTruthy();
    expect(within(mac1).getByText('sync-console')).toBeTruthy();
    expect(mac1.querySelector('td[data-label="活跃 span"]')?.textContent).toBe('0');

    const local = nodeRow('local-win');
    expect(within(local).getByText('local')).toBeTruthy();
    expect(within(local).getByText('LocalCliRunner')).toBeTruthy();
    expect(local.querySelector('td[data-label="活跃 span"]')?.textContent).toBe('2');
  });

  it('online = null 与 lastProbeAt = null →「未记录」；未启用节点照常显示真实 0', () => {
    seedStatus();
    render(<WorkBoard />);
    const mac2 = nodeRow('mac-2');
    expect(mac2.className).toContain('is-disabled');
    expect(within(mac2).getByText('未启用')).toBeTruthy();
    expect(mac2.querySelector('td[data-label="在线状态"]')?.textContent).toBe('—');
    expect(mac2.querySelector('td[data-label="最近探活"]')?.textContent).toBe('—');
    expect(mac2.querySelector('td[data-label="在线状态"] .unrecorded')?.getAttribute('title')).toContain('尚未记录');
    expect(mac2.querySelector('td[data-label="支持 Agent"]')?.textContent).toBe('无');
    expect(mac2.querySelector('td[data-label="活跃 span"]')?.textContent).toBe('0');
    expect(within(mac2).getByText('M3 启用')).toBeTruthy();
  });
});

describe('WorkBoard · 活跃 span 统计', () => {
  it('session_list 未就绪 → 三项读数「未记录」；就绪后按 activeSpanCount / status 统计（0 照常显示）', () => {
    seedStatus();
    render(<WorkBoard />);
    const stats = screen.getByRole('group', { name: '活跃 span 读数' });
    const value = (label: string): string =>
      stats.querySelector(`[data-stat="${label}"] .wb-stat-num`)?.textContent ?? '';
    expect([value('活跃 span'), value('在跑会话'), value('等你回答')]).toEqual(['—', '—', '—']);

    act(() => {
      useWorkspaceStore.setState({
        sessionsStatus: 'ready',
        sessions: [session('a', 'running', 1), session('b', 'waiting_user', 1), session('c', 'done', 0)],
      });
    });
    expect([value('活跃 span'), value('在跑会话'), value('等你回答')]).toEqual(['2', '1', '1']);
    expect(stats.querySelector('[data-stat="活跃 span"]')?.className).toContain('run');

    act(() => {
      useWorkspaceStore.setState({ sessions: [session('c', 'done', 0)] });
    });
    expect([value('活跃 span'), value('在跑会话'), value('等你回答')]).toEqual(['0', '0', '0']);
  });

  it('当前会话活跃 span：状态点映射 + 文件 / MCP / Skill 计数按 parserCaps 三态', () => {
    seedStatus();
    const turns: TurnView[] = [
      {
        id: 't-1',
        seq: 1,
        userPrompt: 'hi',
        refs: [],
        createdAt: T,
        replyText: null,
        spans: [
          span('sp-done', 'done', { queuedAt: T - 3000 }),
          span('sp-wait', 'waiting_user', { queuedAt: T - 2000 }),
          span('sp-run', 'running', { queuedAt: T - 1000 }),
        ],
      },
    ];
    useWorkspaceStore.setState({ activeSessionId: 's-1' });
    useChatStore.setState({
      sessionId: 's-1',
      status: 'ready',
      turns,
      live: { 'sp-run': liveRecord(['file', 'tool'], 30) },
      liveOrder: ['sp-run'],
    });
    render(<WorkBoard />);
    const table = screen.getByRole('table', { name: '当前会话活跃 span' });
    const rows = within(table)
      .getAllByRole('row')
      .slice(1)
      .map((row) => row.getAttribute('data-span'));
    expect(rows).toEqual(['sp-run', 'sp-wait']); // 已跑完的 span 不计入；新的在前

    const run = table.querySelector<HTMLElement>('tr[data-span="sp-run"]') as HTMLElement;
    expect(run.querySelector('.dot')?.className).toBe('dot run pulse');
    expect(within(run).getByText('在跑')).toBeTruthy();
    expect(run.querySelector('td[data-label="原始行"]')?.textContent).toBe('30');
    expect(run.querySelector('td[data-label="文件"]')?.textContent).toBe('1');
    expect(run.querySelector('td[data-label="MCP"] [data-unrecorded="unsupported"]')?.textContent).toBe('—');
    expect(run.querySelector('td[data-label="Skill"]')?.textContent).toBe('0'); // 支持且有记录：真实 0

    const wait = table.querySelector<HTMLElement>('tr[data-span="sp-wait"]') as HTMLElement;
    expect(wait.querySelector('.dot')?.className).toBe('dot warn');
    expect(wait.querySelector('td[data-label="原始行"]')?.textContent).toBe('12');
    expect(wait.querySelector('td[data-label="文件"] [data-unrecorded="unrecorded"]')?.textContent).toBe('—');
  });

  it('未打开会话 / 没有活跃 span 时只显示一行说明（不堆数据）', () => {
    seedStatus();
    render(<WorkBoard />);
    expect(screen.getByText(/未打开会话/)).toBeTruthy();
    expect(screen.queryByRole('table', { name: '当前会话活跃 span' })).toBeNull();
    cleanup();

    useWorkspaceStore.setState({ activeSessionId: 's-1' });
    useChatStore.setState({ sessionId: 's-1', status: 'ready', turns: [] });
    render(<WorkBoard />);
    expect(screen.getByText(/当前会话没有活跃 span/)).toBeTruthy();
  });
});

describe('WorkBoard · 时间轴空态（M2-FE-04）与跳转', () => {
  it('快照尚未读取：只显示读取说明，不绘制任何泳道 / 锚点，也不伪造 0 组', () => {
    seedStatus();
    render(<WorkBoard />);
    const timeline = screen.getByRole('heading', { name: /多轮协作时间轴/ }).closest('section') as HTMLElement;
    expect(timeline.querySelector('[data-scene="board-loading"]')).not.toBeNull();
    expect(timeline.querySelectorAll('.swim-row, .swim-bar, .ev-marker, .wb-group-card')).toHaveLength(0);
    expect(timeline.querySelector('[data-stat="groups"]')).toBeNull();
    expect(document.querySelector('[data-stat="as-of"]')?.textContent).toBe('截至 —');
  });

  it('快照没有任何组 → board-empty 空态（不绘制任何泳道）；返回对话 / 打开算力池复检回调', () => {
    seedStatus();
    useBoardStore.setState({ snapshot: EMPTY_SNAPSHOT });
    const onBack = vi.fn();
    const onOpen = vi.fn();
    render(<WorkBoard onBackToChat={onBack} onOpenNodes={onOpen} />);
    const empty = document.querySelector<HTMLElement>('[data-scene="board-empty"]') as HTMLElement;
    expect(empty).toBeTruthy();
    expect(within(empty).getByRole('heading', { name: '还没有可展示的协作记录' })).toBeTruthy();
    expect(empty.querySelector('[data-illustration="board-empty"]')).not.toBeNull();
    const timeline = empty.closest('section') as HTMLElement;
    expect(within(timeline).queryAllByRole('table')).toHaveLength(0);
    expect(timeline.querySelectorAll('.swim-row, .swim-bar, .ev-marker')).toHaveLength(0);
    // 快照读数：真实 0 照常显示 0
    expect(document.querySelector('[data-stat="running-sessions"] .wb-stat-num')?.textContent).toBe('0');
    expect(document.querySelector('[data-stat="waiting"] .wb-stat-num')?.textContent).toBe('0');

    fireEvent.click(within(empty).getByRole('button', { name: /返回对话工作台/ }));
    expect(onBack).toHaveBeenCalledTimes(1);
    fireEvent.click(within(empty).getByRole('button', { name: /打开设备与模型体检/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '打开设备与模型' }));
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('缺省动作：返回 → ui.view = chat；打开算力池 → ui.modal = nodes', () => {
    seedStatus();
    useBoardStore.setState({ snapshot: EMPTY_SNAPSHOT });
    useUiStore.setState({ view: 'board' });
    render(<WorkBoard />);
    fireEvent.click(screen.getByRole('button', { name: /打开设备与模型体检/ }));
    expect(useUiStore.getState().modal).toBe('nodes');
    fireEvent.click(screen.getByRole('button', { name: /返回对话工作台/ }));
    expect(useUiStore.getState().view).toBe('chat');
  });
});

describe('WorkBoard · 读取与刷新', () => {
  it('「刷新快照」只读重读 cli_status + node_status，不调用 cli_probe', async () => {
    seedStatus();
    render(<WorkBoard />);
    fireEvent.click(screen.getByRole('button', { name: /刷新快照/ }));
    await waitFor(() => expect(hub.ipc.cliStatus).toHaveBeenCalledTimes(1));
    expect(hub.ipc.nodeStatus).toHaveBeenCalledTimes(1);
    expect(hub.ipc.cliProbe).not.toHaveBeenCalled();
    await waitFor(() => expect(useCliStatusStore.getState().status).toBe('ready'));
  });

  it('boot 就绪时自动读取一次（与侧栏共用 store，幂等）', async () => {
    render(
      <ShellContext.Provider value={READY_SHELL}>
        <WorkBoard />
      </ShellContext.Provider>,
    );
    await waitFor(() => expect(within(card('agy')).getByText('就绪')).toBeTruthy());
    expect(hub.ipc.cliStatus).toHaveBeenCalledTimes(1);
    expect(hub.ipc.nodeStatus).toHaveBeenCalledTimes(1);
    expect(nodeRow('mac-1')).toBeTruthy();
  });
});

describe('MainStage · ?stage=board / ?stage=canvas', () => {
  it('?stage=board 渲染 WorkBoard；?stage=canvas 渲染 TopologyCanvas 蓝图', async () => {
    seedStatus();
    resetUiStore({ search: '?stage=board', storage: null });
    render(<MainStage />);
    const board = screen.getByRole('tabpanel');
    expect(board.getAttribute('data-view')).toBe('board');
    expect(board.id).toBe('stage-panel-board');
    expect(await within(board).findByRole('heading', { level: 1, name: '工作看板' })).toBeTruthy();
    expect(within(board).getByRole('table', { name: '设备状态矩阵' })).toBeTruthy();
    cleanup();

    resetUiStore({ search: '?stage=canvas', storage: null });
    render(<MainStage />);
    const canvas = screen.getByRole('tabpanel');
    expect(canvas.getAttribute('data-view')).toBe('canvas');
    expect(await within(canvas).findByRole('heading', { name: '编排画布 · 蓝图' })).toBeTruthy();
    fireEvent.click(within(canvas).getByRole('button', { name: /返回对话工作台/ }));
    expect(useUiStore.getState().view).toBe('chat');
  });
});

/* ───────────────────────── 派生模型（纯函数） ───────────────────────── */

describe('boardModel', () => {
  it('buildCliCards：无数据时固定槽位在位，U-01 锁定卡不依赖数据', () => {
    const cards = buildCliCards(null, null);
    expect(cards.map((c) => c.key)).toEqual(['agy', 'codex', 'claude', 'mac-bridge', 'claude@mac-1']);
    expect(cards[0]).toMatchObject({ stateLabel: '读取中…', running: null, lastProbeAt: null, reading: null });
    expect(cards[2]).toMatchObject({ kind: 'locked', tone: 'lock', stateLabel: '已禁用 · U-01', running: 'n/a' });
    expect(cards.map((c) => c.index)).toEqual(['CLI-01', 'CLI-02', 'CLI-03', 'RT-01', 'RT-02']);
  });

  it('buildCliCards：主节点离线，仍显示 mac-2 可用并汇总运行数', () => {
    const primary = NODES.find((node) => node.id === 'mac-1')!;
    const cards = buildCliCards(CLI, [
      { ...primary, online: false, runningSpans: 0 },
      { ...primary, id: 'mac-2', online: true, runningSpans: 2 },
    ]);
    expect(cards.find(({ key }) => key === 'claude@mac-1')).toMatchObject({
      name: 'Claude@mac-1 / mac-2', tone: 'warn', stateLabel: 'mac-2 可用', running: 2,
      note: 'mac-1：离线 · mac-2：在线',
    });
    expect(cards.find(({ key }) => key === 'claude')).toMatchObject({ kind: 'locked', running: 'n/a' });
  });

  it('buildCliCards：其他本机 CLI 排在 claude 之前；localEnabled = false 的 CLI 同样只给锁定卡', () => {
    const cards = buildCliCards(
      [
        ...CLI,
        cliRow({ executable: 'custom-deepseek', display: 'DeepSeek-Flash 自定义 CLI', localEnabled: false }),
      ],
      NODES,
    );
    expect(cards.map((c) => c.key)).toEqual(['agy', 'codex', 'custom-deepseek', 'claude', 'mac-bridge', 'claude@mac-1']);
    const deepseek = cards[2];
    expect(deepseek).toMatchObject({ kind: 'locked', stateLabel: '已禁用', running: 'n/a', lastProbeAt: 'n/a' });
    expect(deepseek.note).toContain('不提供启用入口');
  });

  it('computeActiveSpanStats：未就绪为 null（不是 0）；锁定的本机 CLI 不计入', () => {
    expect(computeActiveSpanStats(null, null, null)).toEqual({
      sessionSpans: null,
      runningSessions: null,
      waitingSessions: null,
      localSpans: null,
      remoteSpans: null,
    });
    const tampered = CLI.map((row) => (row.executable === 'claude' ? { ...row, runningSpans: 5 } : row));
    const remoteBusy = NODES.map((node) => (node.id === 'mac-1' ? { ...node, runningSpans: 1 } : node));
    expect(computeActiveSpanStats([], tampered, remoteBusy)).toEqual({
      sessionSpans: 0,
      runningSessions: 0,
      waitingSessions: 0,
      localSpans: 2,
      remoteSpans: 1,
    });
  });

  it('buildNodeRows：online 三态；本机 runner 上的 claude agent 标为 U-01 锁定', () => {
    const rows = buildNodeRows([
      { ...NODES[0], agents: ['agy', 'claude'] },
      { ...NODES[1], online: false },
      NODES[2],
    ]);
    expect(rows.map((r) => r.onlineLabel)).toEqual(['在线', '离线', '未记录']);
    expect(rows[0].agents).toEqual([
      { id: 'agy', locked: false },
      { id: 'claude', locked: true },
    ]);
    expect(rows[1].agents).toEqual([{ id: 'claude', locked: false }]);
    expect(rows.map((r) => r.runnerSub)).toEqual(['LocalCliRunner', 'sync-console', 'sync-console']);
  });

  it('spanDotClass：CP §8.4 状态点映射', () => {
    expect(spanDotClass('running')).toBe('run pulse');
    expect(spanDotClass('waiting_user')).toBe('warn');
    expect(spanDotClass('failed')).toBe('err');
    expect(spanDotClass('interrupted')).toBe('err');
    expect(spanDotClass('queued')).toBe('idle');
    expect(spanDotClass('done')).toBe('idle');
  });

  it('buildActiveSpanRows：没有运行期记录时计数为 null（交由 parserCaps 三态渲染）', () => {
    const rows = buildActiveSpanRows(
      [{ id: 't', seq: 1, userPrompt: '', refs: [], createdAt: T, replyText: null, spans: [span('a', 'queued')] }],
      {},
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ lines: 12, file: null, mcp: null, skill: null });
  });
});
