/**
 * FE-08 WorkBoard 组件与派生模型测试（CP §8.3 FE-08 / §8.4 · 定稿 §9.1 FE-08）。
 *
 * 覆盖：
 * - CLI 状态矩阵（buildLocalExecutorRows / describeRemoteTransports）：agy · codex · claude（本机锁定卡：后端报告或
 *   安全策略的放置规则禁止，原因经 isPolicyLockReason 统一显示为「安全策略」；无任何启用 / 探测入口，活跃 span 与探活
 *   「不适用」）· 远端传输卡 transport:ssh（中立的传输方式）· 远端算力池卡 claude@remote；本机 / 远端活跃 span 合计
 *   （锁定的 claude 与远端传输通道行不计入本机）。数据未到时不凭空渲染锁定卡或写死的传输卡。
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
  PlacementRule,
  PolicyProfile,
  SessionSummary,
  SpanState,
  SpanView,
  TurnView,
  WorkBoardSnapshot,
} from '../../../ipc/types';
import { resetBoardStore, useBoardStore } from '../../../state/board';
import { resetChatStore, useChatStore, type SpanLive } from '../../../state/chat';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { POLICY_DENIED_REASON, isPolicyLockReason } from '../../../state/nodes';
import { resetPolicyStore, usePolicyStore } from '../../../state/policy';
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
    detail: '安全策略禁止本机运行：不探测、不调用',
    localEnabled: false,
    disabledReason: POLICY_DENIED_REASON,
  }),
  // 远端传输的通道行（executable = 传输 ID）：描述传输本身，不属于本机 CLI
  cliRow({ executable: 'ssh', display: 'SSH', version: 'node v24.18.0' }),
];

const NODES: NodeStatus[] = [
  {
    id: 'local',
    display: 'Local',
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
    id: 'remote-mac-a',
    display: 'remote-mac-a',
    runner: 'ssh',
    enabled: true,
    online: true,
    agents: ['claude'],
    providers: ['anthropic'],
    runningSpans: 0,
    lastProbeAt: T,
    detail: 'nodes list --json：remote-mac-a 在线',
  },
  {
    id: 'remote-mac-b',
    display: 'remote-mac-b',
    runner: 'ssh',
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
    execNode: 'local',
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
    remoteJobId: null,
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

/** 安全策略的放置规则：禁止在本机运行 claude（设备范围 = 本机；看板经 useLocalPlacementResolver 逐工具判定）。 */
const DENY_LOCAL_CLAUDE: PlacementRule = {
  id: 'rule-local-claude',
  enabled: true,
  selector: { executable: 'claude', deviceScope: 'local' },
  effect: 'deny',
  origin: 'user',
};

function seedPolicy(rules: PlacementRule[]): void {
  const profile: PolicyProfile = {
    id: 'custom',
    active: true,
    rules: { placementRules: rules },
    passthroughAllowlist: {},
    updatedAt: T,
  };
  usePolicyStore.setState({ status: 'ready', profile });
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
  resetPolicyStore();
  resetChatStore();
  useWorkspaceStore.setState(readInitialWorkspace({ search: '', storage: null }));
});

afterEach(() => {
  cleanup();
  resetPolicyStore();
});

/* ───────────────────────── 组件 ───────────────────────── */

describe('WorkBoard · CLI 状态矩阵', () => {
  it('五张读数卡：agy · codex · claude（安全策略锁定）· 远端传输 ssh · Claude 远端算力池', () => {
    seedStatus();
    render(<WorkBoard />);
    expect(screen.getByRole('heading', { level: 1, name: '工作看板' })).toBeTruthy();
    const matrix = screen.getByRole('list', { name: 'CLI 状态读数' });
    const keys = within(matrix)
      .getAllByRole('listitem')
      .map((item) => item.getAttribute('data-cli'));
    expect(keys).toEqual(['agy', 'codex', 'claude', 'transport:ssh', 'claude@remote']);
    // 远端传输的通道行不作为本机 CLI 卡出现
    expect(document.querySelector('[data-cli="ssh"]')).toBeNull();

    const agy = card('agy');
    expect(within(agy).getByText('就绪')).toBeTruthy();
    expect(within(agy).getByText('agy 1.2.3')).toBeTruthy();
    expect(footValue(agy, '活跃 span')).toBe('0'); // 真实零值
    expect(footValue(agy, '最近探活')).not.toBe('未记录');

    expect(within(card('codex')).getByText('运行 2')).toBeTruthy();
    expect(footValue(card('codex'), '活跃 span')).toBe('2');

    const claude = card('claude');
    expect(claude.getAttribute('data-locked')).toBe('true');
    expect(within(claude).getByText(/已禁用 · 安全策略/)).toBeTruthy(); // 后端报告的策略锁定原因统一显示为「安全策略」
    expect(claude.textContent).not.toContain(POLICY_DENIED_REASON);

    const transport = card('transport:ssh');
    expect(within(transport).getByText('远端传输 · SSH')).toBeTruthy(); // 中立的传输方式
    expect(within(transport).getByText('node v24.18.0')).toBeTruthy();
    expect(within(transport).getByText('远端节点 1/1 在线')).toBeTruthy();
    // F07 R1 m1：传输卡类名为 .wb-cli-card.is-transport（不再是旧的 is-bridge），编号 .cli-idx 命中 board.css 的
    // `.wb-cli-card.is-transport .cli-idx` 信号色规则——与远端算力池卡 `.wb-cli-card.is-remote .cli-idx` 一样各命中恰好一个编号
    expect(transport.classList.contains('wb-cli-card')).toBe(true);
    expect(transport.classList.contains('is-transport')).toBe(true);
    expect(transport.classList.contains('is-bridge')).toBe(false);
    const transportIdx = Array.from(document.querySelectorAll<HTMLElement>('.wb-cli-card.is-transport .cli-idx'));
    expect(transportIdx).toHaveLength(1);
    expect(transportIdx[0].closest('[data-cli]')).toBe(transport);
    expect(transportIdx[0].classList.contains('cli-idx')).toBe(true);
    expect(transportIdx[0].textContent).toBe('RT-01');
    expect(document.querySelector('.wb-cli-card.is-bridge')).toBeNull();

    const remote = card('claude@remote');
    expect(within(remote).getByText('Claude@remote-mac-a')).toBeTruthy();
    expect(within(remote).getByText('在线')).toBeTruthy();
    expect(within(remote).getByText('Claude · 远端算力池 · 经 SSH')).toBeTruthy();
    const remoteIdx = Array.from(document.querySelectorAll<HTMLElement>('.wb-cli-card.is-remote .cli-idx'));
    expect(remoteIdx).toHaveLength(1);
    expect(remoteIdx[0].closest('[data-cli]')).toBe(remote);
    expect(remoteIdx[0].textContent).toBe('RT-02');

    const meta = document.querySelector('[data-stat="executor-spans"]');
    expect(meta?.textContent).toContain('本机 2');
    expect(meta?.textContent).toContain('远端 0');
  });

  it('F08 R1 m1 · board.css 源码回归：传输卡编号规则是 `.wb-cli-card.is-transport .cli-idx`（信号色 token），不残留 .is-bridge 选择器', async () => {
    // 读磁盘源码而非 `board.css?raw`：Vitest 未开启 test.css 时任何 .css 请求（含 ?raw）都被替换为空串，
    // 否定断言会空转通过；先断言源码非空
    const source = await readSource('../../../styles/board.css');
    expect(source.length).toBeGreaterThan(10_000);
    // 只看真实规则：去掉注释（注释里保留了 is-bridge → is-transport 的更名说明，不计入）
    const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = /\.wb-cli-card\.is-transport\s+\.cli-idx\s*(?:,[^{]*)?\{([^}]*)\}/.exec(css);
    expect(rule).not.toBeNull();
    expect(rule?.[1]).toMatch(/color:\s*var\(--signal\)/);
    expect(css).toMatch(/\.wb-cli-card\.is-remote\s+\.cli-idx/);
    expect(css).not.toMatch(/\bis-bridge\b/);
  });

  it('安全策略：放置规则禁止本机运行 claude 时只显示锁定卡——无按钮 / 开关，活跃 span 与探活为「不适用 / 不探测」', () => {
    // 纵深防御：即使 cli_status 被篡改为 localEnabled = true、state = ready，放置规则（useLocalPlacementResolver）仍然锁定 claude
    seedPolicy([DENY_LOCAL_CLAUDE]);
    useCliStatusStore.setState({
      status: 'ready',
      cli: CLI.map(
        (row): CliStatus =>
          row.executable === 'claude'
            ? { ...row, localEnabled: true, disabledReason: null, state: 'ready', runningSpans: 3 }
            : row,
      ),
      nodes: NODES,
    });
    render(<WorkBoard />);
    const claude = card('claude');
    expect(claude.getAttribute('data-locked')).toBe('true');
    expect(within(claude).getByText(/已禁用 · 安全策略/)).toBeTruthy();
    expect(claude.textContent).not.toContain(POLICY_DENIED_REASON); // 策略拒绝原因的原文不直接呈现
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
    // M0·F07 R1 m3：节点快照未到时不以固定厂商名占远端算力池卡位
    expect(document.querySelector('[data-cli$="@remote"]')).toBeNull();
    // 本机锁定只按后端报告 / 安全策略判定：数据未到时不凭空渲染锁定卡，也不注入写死的远端传输卡
    expect(document.querySelector('[data-cli="claude"]')).toBeNull();
    expect(document.querySelector('[data-cli^="transport:"]')).toBeNull();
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

    const remoteA = nodeRow('remote-mac-a');
    expect(within(remoteA).getByText('已启用')).toBeTruthy();
    expect(within(remoteA).getByText('在线')).toBeTruthy();
    expect(within(remoteA).getByRole('listitem').textContent).toBe('claude');
    expect(remoteA.querySelector('td[data-label="传输 runner"] code')?.textContent).toBe('ssh');
    expect(within(remoteA).getByText('SSH')).toBeTruthy(); // 中立的传输方式（transportKindLabel）
    expect(remoteA.querySelector('td[data-label="活跃 span"]')?.textContent).toBe('0');

    const local = nodeRow('local');
    expect(local.querySelector('td[data-label="传输 runner"] code')?.textContent).toBe('local');
    expect(within(local).getByText('本机')).toBeTruthy();
    expect(local.querySelector('td[data-label="活跃 span"]')?.textContent).toBe('2');
  });

  it('online = null 与 lastProbeAt = null →「未记录」；未启用节点照常显示真实 0', () => {
    seedStatus();
    render(<WorkBoard />);
    const remoteB = nodeRow('remote-mac-b');
    expect(remoteB.className).toContain('is-disabled');
    expect(within(remoteB).getByText('未启用')).toBeTruthy();
    expect(remoteB.querySelector('td[data-label="在线状态"]')?.textContent).toBe('—');
    expect(remoteB.querySelector('td[data-label="最近探活"]')?.textContent).toBe('—');
    expect(remoteB.querySelector('td[data-label="在线状态"] .unrecorded')?.getAttribute('title')).toContain('尚未记录');
    expect(remoteB.querySelector('td[data-label="支持 Agent"]')?.textContent).toBe('无');
    expect(remoteB.querySelector('td[data-label="活跃 span"]')?.textContent).toBe('0');
    expect(within(remoteB).getByText('M3 启用')).toBeTruthy();
  });

  it('本机节点上被放置规则禁止的 agent 以锁定芯片显示，提示可承载它的远端设备', () => {
    seedPolicy([DENY_LOCAL_CLAUDE]);
    useCliStatusStore.setState({
      status: 'ready',
      cli: CLI,
      nodes: NODES.map((node) => (node.id === 'local' ? { ...node, agents: ['agy', 'claude'] } : node)),
      cliError: null,
      nodesError: null,
    });
    render(<WorkBoard />);
    const chips = within(nodeRow('local')).getAllByRole('listitem');
    expect(chips.map((chip) => [chip.textContent, chip.className])).toEqual([
      ['agy', 'wb-chip'],
      ['claude', 'wb-chip is-locked'],
    ]);
    expect(chips[1].getAttribute('title')).toBe('当前安全策略不允许在本机运行 claude：可经远端设备 remote-mac-a 运行');
    // 远端节点不受本机放置规则约束
    expect(within(nodeRow('remote-mac-a')).getByRole('listitem').className).toBe('wb-chip');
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
    expect(nodeRow('remote-mac-a')).toBeTruthy();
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
  it('buildCliCards：无数据时固定槽位在位；不以固定厂商名占远端算力池卡位（M0·F07 R1 m3），也不凭空渲染锁定卡或写死的传输卡', () => {
    const cards = buildCliCards(null, null);
    expect(cards.map((c) => c.key)).toEqual(['agy', 'codex']);
    expect(cards[0]).toMatchObject({ stateLabel: '读取中…', running: null, lastProbeAt: null, reading: null });
    expect(cards.map((c) => c.index)).toEqual(['CLI-01', 'CLI-02']);
    expect(cards.some((c) => c.kind === 'locked' || c.kind === 'transport' || c.kind === 'remote')).toBe(false);
  });

  it('buildCliCards：后端策略锁定 →「已禁用 · 安全策略」锁定卡；远端传输卡 transport:<传输> 只呈现中立的传输方式', () => {
    const cards = buildCliCards(CLI, NODES);
    expect(cards.map((c) => c.key)).toEqual(['agy', 'codex', 'claude', 'transport:ssh', 'claude@remote']);
    expect(cards.map((c) => c.index)).toEqual(['CLI-01', 'CLI-02', 'CLI-03', 'RT-01', 'RT-02']);
    expect(isPolicyLockReason(POLICY_DENIED_REASON)).toBe(true);
    expect(cards[2]).toMatchObject({
      kind: 'locked',
      tone: 'lock',
      stateLabel: '已禁用 · 安全策略',
      reading: '不探测 · 不调用',
      running: 'n/a',
      lastProbeAt: 'n/a',
    });
    expect(cards[2].note).not.toContain(POLICY_DENIED_REASON);
    expect(cards[3]).toMatchObject({
      kind: 'transport',
      name: 'ssh',
      sub: '远端传输 · SSH',
      tone: 'ok',
      stateLabel: '就绪',
      reading: 'node v24.18.0',
      running: 0,
      note: '远端节点 1/1 在线',
    });
    expect(cards[4]).toMatchObject({
      kind: 'remote',
      name: 'Claude@remote-mac-a',
      sub: 'Claude · 远端算力池 · 经 SSH',
      tone: 'ok',
      stateLabel: '在线',
      reading: 'claude',
    });
  });

  it('buildCliCards：放置规则逐工具判定——策略禁止即锁定；策略已允许时后端残留的策略锁定原因视为已解除', () => {
    const fresh = CLI.map((row) =>
      row.executable === 'claude' ? { ...row, localEnabled: true, disabledReason: null } : row,
    );
    const denied = buildCliCards(fresh, NODES, {}, (id) => id !== 'claude');
    expect(denied.find((c) => c.key === 'claude')).toMatchObject({
      kind: 'locked',
      stateLabel: '已禁用 · 安全策略',
      running: 'n/a',
    });
    const allowed = buildCliCards(CLI, NODES, {}, () => true);
    expect(allowed.find((c) => c.key === 'claude')).toMatchObject({ kind: 'local', stateLabel: '未探测' });
  });

  it('buildCliCards：远端算力池汇总可承载该工具的任意远端节点——首选节点离线时显示其余可用节点并汇总运行数', () => {
    const primary = NODES.find((node) => node.id === 'remote-mac-a')!;
    const cards = buildCliCards(CLI, [
      { ...primary, online: false, runningSpans: 0 },
      { ...primary, id: 'remote-mac-b', online: true, runningSpans: 2 },
    ]);
    expect(cards.find(({ key }) => key === 'claude@remote')).toMatchObject({
      name: 'Claude · 远端', tone: 'warn', stateLabel: 'remote-mac-b 可用', running: 2,
      note: 'remote-mac-a：离线 · remote-mac-b：在线',
    });
    expect(cards.find(({ key }) => key === 'claude')).toMatchObject({ kind: 'locked', running: 'n/a' });
  });

  it('buildCliCards：未锁定的其他本机 CLI 排在锁定卡之前；localEnabled = false 的 CLI 同样只给锁定卡', () => {
    const cards = buildCliCards(
      [
        ...CLI,
        cliRow({ executable: 'custom-deepseek', display: 'DeepSeek-Flash 自定义 CLI', localEnabled: false }),
        cliRow({ executable: 'opencode', display: 'OpenCode CLI' }),
      ],
      NODES,
    );
    expect(cards.map((c) => c.key)).toEqual([
      'agy',
      'codex',
      'opencode',
      'claude',
      'custom-deepseek',
      'transport:ssh',
      'claude@remote',
    ]);
    const deepseek = cards[4];
    expect(deepseek).toMatchObject({
      kind: 'locked',
      stateLabel: '已禁用',
      reading: '本机禁用',
      running: 'n/a',
      lastProbeAt: 'n/a',
    });
    expect(deepseek.note).toContain('不提供启用入口');
  });

  it('computeActiveSpanStats：未就绪为 null（不是 0）；锁定的本机 CLI 与远端传输通道行不计入本机', () => {
    expect(computeActiveSpanStats(null, null, null)).toEqual({
      sessionSpans: null,
      runningSessions: null,
      waitingSessions: null,
      localSpans: null,
      remoteSpans: null,
    });
    const tampered = CLI.map((row) =>
      row.executable === 'claude'
        ? { ...row, runningSpans: 5 }
        : row.executable === 'ssh'
          ? { ...row, runningSpans: 4 }
          : row,
    );
    const remoteBusy = NODES.map((node) => (node.id === 'remote-mac-a' ? { ...node, runningSpans: 1 } : node));
    expect(computeActiveSpanStats([], tampered, remoteBusy)).toEqual({
      sessionSpans: 0,
      runningSessions: 0,
      waitingSessions: 0,
      localSpans: 2,
      remoteSpans: 1,
    });
  });

  it('buildNodeRows：online 三态；中立的传输方式；本机节点上被放置规则禁止的 agent 标为锁定（策略未就绪不标）', () => {
    const nodes: NodeStatus[] = [{ ...NODES[0], agents: ['agy', 'claude'] }, { ...NODES[1], online: false }, NODES[2]];
    const rows = buildNodeRows(nodes, (id) => id !== 'claude');
    expect(rows.map((r) => r.onlineLabel)).toEqual(['在线', '离线', '未记录']);
    expect(rows[0].agents).toEqual([
      { id: 'agy', locked: false },
      { id: 'claude', locked: true },
    ]);
    // 远端节点不受本机放置规则约束
    expect(rows[1].agents).toEqual([{ id: 'claude', locked: false }]);
    expect(rows.map((r) => r.runnerSub)).toEqual(['本机', 'SSH', 'SSH']);
    // 策略未就绪（access 缺省）：不标锁定，由后端裁决
    expect(buildNodeRows(nodes)[0].agents.every((agent) => !agent.locked)).toBe(true);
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

/* ───────────────────────── 源码读取 ───────────────────────── */

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

/** node 内置模块以非字面量说明符动态导入（与画布 / 审阅单测一致：jsdom 环境下绕开 Vite 对 node: 说明符的浏览器侧解析）。 */
async function readSource(rel: string): Promise<string> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const url = (await import(/* @vite-ignore */ urlSpec)) as NodeUrl;
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}
