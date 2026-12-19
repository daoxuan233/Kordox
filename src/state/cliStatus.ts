/**
 * 侧栏底部 CLI 状态胶囊：本机 agy、codex，以及按工具汇总的远端算力池。
 *
 * - 数据：boot 就绪后读取一次 cli_status 与 node_status（并行、各自容错），之后由 `cli:status` / `node:status`
 *   事件整表替换（FE-09：事件由壳层全局事件桥 state/eventBridge.ts 只订阅一次；TopBar 节点入口、侧栏胶囊、
 *   看板与算力池共用本 store）。
 * - 本机胶囊（localPill）：按 executable 读取 cli_status；本机能否运行由安全策略的放置规则决定，后端以
 *   localEnabled / disabledReason 报告，这里只如实呈现。
 * - 远端胶囊（remotePill / remotePills）：中立的远端节点抽象——按工具匹配 node_status 中任意非本机传输的节点
 *   （remoteNodesFor），不限定传输插件或节点 ID；传输通道状态取 cli_status 中与节点 runner 同名的通道行。
 *   胶囊 ID 为 `<工具>@remote`（remotePillId）。远端节点尚未上报任何工具时（M1-F05 · M0·F07 R1 m3）不再以固定厂商名
 *   占位：改按调用方传入的配置推导结果（configuredRemoteAgents：别名配置中默认落在远端设备上的角色所用工具）保留胶囊位；
 *   没有上报、也没有可推导的配置时不显示远端胶囊位。
 * - 语气：run（有运行中的 span，带脉冲）/ ok / warn / err / idle（未记录、未启用、读取中）。
 * - 点击任意胶囊打开 NodesModal（ui.modal = 'nodes'，完整算力池页由 FE-07 接入）。
 */

import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import type { AliasSnapshot, CliStatus, NodeStatus } from '../ipc/types';
import type { LoadStatus } from './projects';
import { formatAbsoluteTime } from './sidebarTree';

export type CliPillTone = 'ok' | 'run' | 'warn' | 'err' | 'idle';
/** 远端算力池胶囊 ID：`<工具>@remote`（不绑定任何传输或节点）。 */
export type RemotePillId = `${string}@remote`;
/** 胶囊 ID：本机胶囊即工具的 executable（如 agy / codex），远端胶囊见 RemotePillId。 */
export type CliPillId = string;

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

/* ───────────────────────── 远端节点抽象（中立） ───────────────────────── */

/** 侧栏固定展示的本机工具胶囊（顺序即展示顺序）。 */
export const LOCAL_PILL_EXECUTABLES: readonly string[] = ['agy', 'codex'];

/** 远端节点探活鉴权失败时后端写入 node_status.detail 的错误码（bindings/ErrorCode.ts 的枚举值）。 */
export const REMOTE_AUTH_FAILED_DETAIL = 'REMOTE_AUTH_FAILED';

const REMOTE_PILL_SUFFIX = '@remote';

/** 工具 → 远端算力池胶囊 ID。 */
export function remotePillId(agent: string): RemotePillId {
  return `${agent}${REMOTE_PILL_SUFFIX}`;
}

export function isRemotePillId(id: string): id is RemotePillId {
  return id.length > REMOTE_PILL_SUFFIX.length && id.endsWith(REMOTE_PILL_SUFFIX);
}

/** 远端胶囊 ID → 工具；不是远端胶囊时返回 null。 */
export function remotePillAgent(id: string): string | null {
  return isRemotePillId(id) ? id.slice(0, -REMOTE_PILL_SUFFIX.length) : null;
}

/** 节点是否在远端（任意非本机传输）。 */
export function isRemoteNode(node: Pick<NodeStatus, 'runner'>): boolean {
  return node.runner !== 'local';
}

/** 可承载某工具（executable，如 claude）的远端节点：任意非本机传输，保持 node_status 顺序。 */
export function remoteNodesFor(nodes: readonly NodeStatus[] | null | undefined, agent: string): NodeStatus[] {
  return (nodes ?? []).filter((node) => isRemoteNode(node) && node.agents.includes(agent));
}

/**
 * 首选远端节点：preferred（如角色默认节点）可承载该工具时取之（不论启用与否，是否回落由调用方判定），
 * 否则取第一个已启用的可承载节点；都没有 → null。
 */
export function preferredRemoteNode(
  nodes: readonly NodeStatus[] | null | undefined,
  agent: string,
  preferred: string | null = null,
): NodeStatus | null {
  const pool = remoteNodesFor(nodes, agent);
  return pool.find((node) => node.id === preferred) ?? pool.find((node) => node.enabled) ?? null;
}

/**
 * 从别名配置推导「应在远端运行」的工具（M1-F05 · M0·F07 R1 m3）：默认设备（RoleDefault.node）是非本机传输节点的
 * 角色，取其默认别名的可执行程序；按角色顺序去重。快照缺失或没有落在远端的角色时为空数组（不臆造任何厂商）。
 */
export function configuredRemoteAgents(
  snapshot: Pick<AliasSnapshot, 'roles' | 'aliases' | 'nodes'> | null | undefined,
): string[] {
  const agents: string[] = [];
  for (const role of snapshot?.roles ?? []) {
    const node = snapshot?.nodes.find((item) => item.id === role.default.node);
    if (!node || !isRemoteNode(node)) continue;
    const executable = snapshot?.aliases.find((alias) => alias.id === role.default.alias)?.executable;
    if (executable && !agents.includes(executable)) agents.push(executable);
  }
  return agents;
}

/**
 * 远端胶囊位对应的工具：远端节点上报的全部工具（按首次出现顺序）；没有任何上报时取 `configured`（调用方从角色 /
 * 项目配置推导，见 configuredRemoteAgents）；两者都为空时返回空数组——不显示远端胶囊位，不以固定厂商名占位。
 */
export function remoteAgents(
  nodes: readonly NodeStatus[] | null | undefined,
  configured: readonly string[] = [],
): string[] {
  const agents: string[] = [];
  for (const node of nodes ?? []) {
    if (!isRemoteNode(node)) continue;
    for (const agent of node.agents) if (!agents.includes(agent)) agents.push(agent);
  }
  if (agents.length > 0) return agents;
  for (const agent of configured) if (agent !== '' && !agents.includes(agent)) agents.push(agent);
  return agents;
}

/** 工具的展示名：首字母大写（claude → Claude）。 */
export function agentLabel(agent: string): string {
  return agent === '' ? agent : `${agent[0].toUpperCase()}${agent.slice(1)}`;
}

/* ───────────────────────── 胶囊（纯函数） ───────────────────────── */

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

function nodeStateLabel(node: NodeStatus): string {
  if (!node.enabled) return '未启用';
  return node.online === true ? '在线' : node.online === false ? '离线' : '未记录';
}

/** 本机工具胶囊：cli_status 中该 executable 的行（读取失败 / 读取中 / 未记录均有对应状态）。 */
export function localPill(
  executable: string,
  cli: readonly CliStatus[] | null,
  error: AppError | null = null,
): CliPill {
  const base = { id: executable, label: executable, running: 0 };
  if (error) {
    return {
      ...base,
      tone: 'warn',
      stateLabel: '状态未知',
      detail: `${executable}：cli_status 读取失败（${error.code}）`,
    };
  }
  if (cli === null) {
    return { ...base, tone: 'idle', stateLabel: '读取中…', detail: `${executable}：正在读取 CLI 状态…` };
  }
  const entry = cli.find((c) => c.executable === executable);
  if (!entry) {
    return { ...base, tone: 'idle', stateLabel: '未记录', detail: `${executable}：cli_status 中没有该 CLI` };
  }

  const lines = [
    `${entry.display}（${executable}）`,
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

/**
 * 某工具的远端算力池胶囊：可承载该工具的远端节点（remoteNodesFor）汇总在线 / 运行情况，
 * 并带上这些节点所用传输在 cli_status 中的通道行状态。
 */
export function remotePill(
  agent: string,
  cli: readonly CliStatus[] | null,
  nodes: readonly NodeStatus[] | null,
  nodesError: AppError | null = null,
): CliPill {
  const name = agentLabel(agent);
  const pool = remoteNodesFor(nodes, agent);
  const label = pool.length === 1 ? `${name}@${pool[0].id}` : `${name} · 远端`;
  const base = { id: remotePillId(agent), label, running: 0 };
  if (nodesError) {
    return { ...base, tone: 'warn', stateLabel: '状态未知', detail: `远端设备状态读取失败（${nodesError.code}）` };
  }
  if (nodes === null) return { ...base, tone: 'idle', stateLabel: '读取中…', detail: '正在读取远端设备状态…' };
  if (pool.length === 0) {
    return { ...base, tone: 'idle', stateLabel: '未配置', detail: `没有可承载 ${name} 的远端设备` };
  }

  const channels = [...new Set(pool.map((node) => node.runner))].flatMap((transport) => {
    const row = cli?.find((c) => c.executable === transport);
    return row ? [row] : [];
  });
  const lines = pool.flatMap((node) => [
    `${node.id}：${nodeStateLabel(node)} · 运行 ${node.runningSpans}`,
    ...(node.detail ? [node.detail] : []),
    probeLine(node.lastProbeAt),
  ]);
  for (const channel of channels) {
    lines.push(`远端传输 ${channel.display}：${channel.state}${channel.detail ? ` · ${channel.detail}` : ''}`);
  }
  const detail = lines.join('\n');
  const running = pool.reduce((sum, node) => sum + Math.max(0, node.runningSpans), 0);
  const enabled = pool.filter((node) => node.enabled);
  const online = enabled.filter((node) => node.online === true);

  if (pool.some((node) => node.detail === REMOTE_AUTH_FAILED_DETAIL)) {
    return { ...base, running, tone: 'warn', stateLabel: '鉴权失败', detail };
  }
  if (enabled.length === 0) return { ...base, tone: 'idle', stateLabel: '未启用', detail };
  if (channels.some((channel) => channel.state === 'missing' || channel.state === 'error')) {
    return { ...base, running, tone: 'warn', stateLabel: '传输异常', detail };
  }
  if (online.length === 0) {
    return enabled.some((node) => node.online === null)
      ? { ...base, running, tone: 'idle', stateLabel: '未记录', detail }
      : { ...base, running, tone: 'err', stateLabel: '离线', detail };
  }
  if (online.length < pool.length) {
    return { ...base, running, tone: 'warn', stateLabel: `${online.map((node) => node.id).join(' / ')} 可用`, detail };
  }
  return running > 0
    ? { ...base, running, tone: 'run', stateLabel: `运行 ${running}`, detail }
    : { ...base, tone: 'ok', stateLabel: '在线', detail };
}

/**
 * 远端算力池胶囊：远端节点上报的每个工具一枚（remoteAgents 顺序）；尚无上报时按 `configured`（配置推导）保留胶囊位，
 * 都没有时不出现。
 */
export function remotePills(
  cli: readonly CliStatus[] | null,
  nodes: readonly NodeStatus[] | null,
  nodesError: AppError | null = null,
  configured: readonly string[] = [],
): CliPill[] {
  return remoteAgents(nodes, configured).map((agent) => remotePill(agent, cli, nodes, nodesError));
}

/**
 * cli_status + node_status → 本机胶囊（LOCAL_PILL_EXECUTABLES）+ 远端算力池胶囊（纯函数）。
 * `configured`：远端节点尚未上报工具时用于保留远端胶囊位的配置推导结果（见 configuredRemoteAgents）。
 */
export function summarizeCliPills(
  cli: readonly CliStatus[] | null,
  nodes: readonly NodeStatus[] | null,
  errors: { cli?: AppError | null; nodes?: AppError | null } = {},
  configured: readonly string[] = [],
): CliPill[] {
  return [
    ...LOCAL_PILL_EXECUTABLES.map((executable) => localPill(executable, cli, errors.cli ?? null)),
    ...remotePills(cli, nodes, errors.nodes ?? null, configured),
  ];
}

/* ───────────────────────── store ───────────────────────── */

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
