/**
 * 侧栏底部 CLI 状态胶囊：agy、codex、远端 Claude 算力池。
 *
 * - 数据：boot 就绪后读取一次 cli_status 与 node_status（并行、各自容错），之后由 `cli:status` / `node:status`
 *   事件整表替换（FE-09：事件由壳层全局事件桥 state/eventBridge.ts 只订阅一次；TopBar 节点入口、侧栏胶囊、
 *   看板与算力池共用本 store）。
 * - U-01：本机 `claude` 永远不作为本机可执行入口；Claude 只经 mac-bridge。
 * - 语气：run（有运行中的 span，带脉冲）/ ok / warn / err / idle（未记录、未启用、读取中）。
 * - 点击任意胶囊打开 NodesModal（ui.modal = 'nodes'，完整算力池页由 FE-07 接入）。
 */

import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import type { CliStatus, NodeStatus } from '../ipc/types';
import type { LoadStatus } from './projects';
import { formatAbsoluteTime } from './sidebarTree';

export type CliPillTone = 'ok' | 'run' | 'warn' | 'err' | 'idle';
export type CliPillId = 'agy' | 'codex' | 'claude@mac-1';

export interface CliPill {
  id: CliPillId;
  /** 胶囊上的名称。 */
  label: string;
  tone: CliPillTone;
  /** 简短状态，如「就绪」「离线」「运行 1」。 */
  stateLabel: string;
  /** 悬停提示（多行）。 */
  detail: string;
  running: number;
}

export interface CliStatusSnapshot {
  status: LoadStatus;
  cli: CliStatus[] | null;
  nodes: NodeStatus[] | null;
  cliError: AppError | null;
  nodesError: AppError | null;
}

export interface CliStatusActions {
  load(options?: { force?: boolean }): Promise<void>;
  applyCli(list: unknown): void;
  applyNodes(list: unknown): void;
}

export type CliStatusStore = CliStatusSnapshot & CliStatusActions;

const INITIAL: CliStatusSnapshot = {
  status: 'idle',
  cli: null,
  nodes: null,
  cliError: null,
  nodesError: null,
};

/** 固定远端节点白名单（U-01）与默认优先顺序。 */
export const CLAUDE_REMOTE_NODE = 'mac-1';
export const CLAUDE_REMOTE_NODES = [CLAUDE_REMOTE_NODE, 'mac-2'] as const;
export type ClaudeRemoteNode = (typeof CLAUDE_REMOTE_NODES)[number];
export const CLAUDE_REMOTE_LABEL = 'Claude@mac-1 / mac-2';

export function claudeRemoteNodes(nodes: readonly NodeStatus[] | null) {
  return CLAUDE_REMOTE_NODES.flatMap((id) => {
    const node = nodes?.find((item) => item.id === id && item.runner === 'mac-bridge'
      && item.agents.includes('claude') && item.providers.includes('anthropic'));
    return node ? [{ ...node, id }] : [];
  });
}

function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

function probeLine(at: number | null): string {
  return `最近探活：${at === null ? '未记录' : formatAbsoluteTime(at)}`;
}

function localPill(
  id: 'agy' | 'codex',
  cli: readonly CliStatus[] | null,
  error: AppError | null,
): CliPill {
  const base = { id, label: id, running: 0 };
  if (error) {
    return { ...base, tone: 'warn', stateLabel: '状态未知', detail: `${id}：cli_status 读取失败（${error.code}）` };
  }
  if (cli === null) return { ...base, tone: 'idle', stateLabel: '读取中…', detail: `${id}：正在读取 CLI 状态…` };
  const entry = cli.find((c) => c.executable === id);
  if (!entry) return { ...base, tone: 'idle', stateLabel: '未记录', detail: `${id}：cli_status 中没有该 CLI` };

  const lines = [
    `${entry.display}（${id}）`,
    `路径：${entry.resolvedPath ?? '未记录'}${entry.programKind ? ` · ${entry.programKind}` : ''}`,
    `版本：${entry.version ?? '未记录'}`,
  ];
  if (entry.proxyEnv !== 'n/a') lines.push(`代理变量：${entry.proxyEnv === 'present' ? '已配置' : '缺失'}`);
  if (entry.detail) lines.push(entry.detail);
  lines.push(probeLine(entry.lastProbeAt));
  const detail = lines.join('\n');
  const running = Math.max(0, entry.runningSpans);

  if (!entry.localEnabled) {
    return { ...base, tone: 'idle', stateLabel: `已禁用${entry.disabledReason ? ` · ${entry.disabledReason}` : ''}`, detail };
  }
  switch (entry.state) {
    case 'ready':
      return running > 0
        ? { ...base, running, tone: 'run', stateLabel: `运行 ${running}`, detail }
        : { ...base, tone: 'ok', stateLabel: '就绪', detail };
    case 'missing':
      return { ...base, tone: 'err', stateLabel: '未找到', detail };
    case 'error':
      return { ...base, running, tone: 'err', stateLabel: entry.proxyEnv === 'missing' ? '缺代理' : '异常', detail };
    default:
      return { ...base, tone: 'idle', stateLabel: '未探测', detail };
  }
}

function claudePill(
  cli: readonly CliStatus[] | null,
  nodes: readonly NodeStatus[] | null,
  nodesError: AppError | null,
): CliPill {
  const pool = claudeRemoteNodes(nodes);
  // Keep the legacy key for selectors and the single-node label for older snapshots.
  const label = pool.length > 1 ? CLAUDE_REMOTE_LABEL : `Claude@${pool[0]?.id ?? CLAUDE_REMOTE_NODE}`;
  const base = { id: 'claude@mac-1' as const, label, running: 0 };
  const u01 = 'U-01：本机 claude 已禁用（不探测、不调用），Claude 只经 mac-bridge 在 mac-1 / mac-2 远端运行。';
  if (nodesError) {
    return { ...base, tone: 'warn', stateLabel: '状态未知', detail: `node_status 读取失败（${nodesError.code}）\n${u01}` };
  }
  if (nodes === null) return { ...base, tone: 'idle', stateLabel: '读取中…', detail: `正在读取节点状态…\n${u01}` };
  if (pool.length === 0) return { ...base, tone: 'idle', stateLabel: '未配置', detail: `没有可承载 Claude 的远端 Mac 节点\n${u01}` };

  const bridge = cli?.find((c) => c.executable === 'mac-bridge') ?? null;
  const lines = pool.flatMap((node) => [
    `${node.id}：${!node.enabled ? '未启用' : node.online === true ? '在线' : node.online === false ? '离线' : '未记录'} · 运行 ${node.runningSpans}`,
    ...(node.detail ? [node.detail] : []),
    probeLine(node.lastProbeAt),
  ]);
  if (bridge) lines.push(`mac-bridge：${bridge.state}${bridge.detail ? ` · ${bridge.detail}` : ''}`);
  lines.push(u01);
  const detail = lines.join('\n');
  const running = pool.reduce((sum, node) => sum + Math.max(0, node.runningSpans), 0);
  const enabled = pool.filter((node) => node.enabled);
  const online = enabled.filter((node) => node.online === true);

  if (nodes.some((node) => node.runner === 'mac-bridge' && node.detail === 'BRIDGE_AUTH_FAILED')) {
    return { ...base, running, tone: 'warn', stateLabel: '鉴权失败', detail };
  }
  if (enabled.length === 0) return { ...base, tone: 'idle', stateLabel: '未启用', detail };
  if (bridge && (bridge.state === 'missing' || bridge.state === 'error')) {
    return { ...base, running, tone: 'warn', stateLabel: 'bridge 异常', detail };
  }
  if (online.length === 0) {
    return enabled.some((node) => node.online === null) ? { ...base, running, tone: 'idle', stateLabel: '未记录', detail }
      : { ...base, running, tone: 'err', stateLabel: '离线', detail };
  }
  if (online.length < pool.length) {
    return { ...base, running, tone: 'warn', stateLabel: `${online.map((node) => node.id).join(' / ')} 可用`, detail };
  }
  return running > 0
    ? { ...base, running, tone: 'run', stateLabel: `运行 ${running}`, detail }
    : { ...base, tone: 'ok', stateLabel: '在线', detail };
}

/** cli_status + node_status → 三个胶囊（纯函数）。 */
export function summarizeCliPills(
  cli: readonly CliStatus[] | null,
  nodes: readonly NodeStatus[] | null,
  errors: { cli?: AppError | null; nodes?: AppError | null } = {},
): CliPill[] {
  return [
    localPill('agy', cli, errors.cli ?? null),
    localPill('codex', cli, errors.cli ?? null),
    claudePill(cli, nodes, errors.nodes ?? null),
  ];
}

export const useCliStatusStore = create<CliStatusStore>()((set, get) => ({
  ...INITIAL,

  load: async ({ force = false } = {}) => {
    const current = get();
    if (!force && (current.status === 'loading' || current.status === 'ready')) return;
    const startCli = current.cli;
    const startNodes = current.nodes;
    set({ status: 'loading' });
    const [cli, nodes] = await Promise.allSettled([
      attempt(() => ipc.cliStatus()),
      attempt(() => ipc.nodeStatus()),
    ]);
    const now = get();
    // 读取期间若已收到 cli:status / node:status 事件，以更新的事件数据为准
    const cliFromEvent = now.cli !== startCli;
    const nodesFromEvent = now.nodes !== startNodes;
    set({
      status: 'ready',
      cli: cliFromEvent
        ? now.cli
        : cli.status === 'fulfilled' && Array.isArray(cli.value)
          ? cli.value
          : now.cli,
      cliError: cliFromEvent || cli.status === 'fulfilled' ? null : toAppError(cli.reason),
      nodes: nodesFromEvent
        ? now.nodes
        : nodes.status === 'fulfilled' && Array.isArray(nodes.value)
          ? nodes.value
          : now.nodes,
      nodesError: nodesFromEvent || nodes.status === 'fulfilled' ? null : toAppError(nodes.reason),
    });
  },

  // 同一事件负载被全局事件桥与组件的遗留订阅重复投递时（同一数组对象）不重复写入
  applyCli: (list) => {
    if (!Array.isArray(list) || list === get().cli) return;
    set({ cli: list as CliStatus[], cliError: null });
  },

  applyNodes: (list) => {
    if (!Array.isArray(list) || list === get().nodes) return;
    set({ nodes: list as NodeStatus[], nodesError: null });
  },
}));

export function isCliStatusSettled(state: Pick<CliStatusSnapshot, 'status'>): boolean {
  return state.status === 'ready' || state.status === 'error';
}

/** 测试隔离。 */
export function resetCliStatusStore(): void {
  useCliStatusStore.setState(INITIAL);
}
