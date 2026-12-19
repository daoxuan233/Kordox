/**
 * 算力节点状态（FE-02 · TopBar 节点状态入口；FE-07 · NodesModal 算力池页；V1.2 M0-F04 · 中立传输与通用放置规则）。
 *
 * FE-02：
 * - 数据：boot 完成后调用一次 node_status，之后由 `node:status` 事件整表替换（探活完成或节点状态变化时推送）。
 *   FE-09：节点数据统一存放在 cliStatus store，事件由壳层全局事件桥只订阅一次（useNodeStatus 只读该 store）。
 * - 摘要只统计 enabled 的节点：online = true 计为在线，false 计为离线，null（未探测）计为未记录。
 *   语气：有运行中的 span → run；有离线 → warn（全部离线 → err）；全部在线 → ok；尚无探测结果 → idle。
 *
 * 算力池（M0-F04）：
 * - 本机 CLI 执行器行（buildLocalExecutorRows）：cli_status × aliases_snapshot.executables 合并；远端传输（非本机的
 *   runner，如 SSH / 局域网 / 扩展插件通道）不在此表，见 describeRemoteTransports。
 * - 本机锁定（isLocallyLocked）：安全策略的放置规则判定为禁止（state/policy.ts · localPlacementResolver），或后端报告
 *   localEnabled = false 时锁定；策略已允许而后端仍带策略锁定原因时视为已解除（等待后端推送刷新）。
 *   锁定的 CLI 不进入任何 live 探针清单（liveProbeTargets / sanitizeProbeExecutables 双重过滤）。
 * - 远端传输行（describeRemoteTransports）：按传输 ID 汇总配置启用态、cli_status 中的通道状态与 node_status 的节点
 *   在线数；界面只呈现中立的传输方式（本机 / SSH / 局域网 / 扩展通道）。
 * - 探针清单与探针 store（useProbeStore，含放置确认）定义在 state/probe.ts（只被懒加载的算力池 / 初始化向导使用，
 *   不进入口 chunk；AD-20），经本模块原样转出，调用方引用路径不变。
 * - 看板模型与组件共用同一组纯接口：buildLocalExecutorRows（本机执行器行）、describeRemoteTransports（远端传输行）、
 *   isPolicyLockReason（锁定原因是否来自安全策略）与 useLocalPlacementResolver（组件内逐工具放置判定）；后两者由
 *   state/policy.ts 定义、经本模块转出，调用方无需区分来源。远端传输只按配置与节点上报识别，不注入任何写死的通道。
 */

import { useCallback, useEffect, useMemo } from 'react';
import type { AppError } from '../ipc/errors';
import type { CliStatus, ExecutableView, NodeStatus, RunnerView } from '../ipc/types';
import { useCliStatusStore } from './cliStatus';
import { POLICY_DENIED_REASON, isPolicyLockReason, type LocalPlacementResolver } from './policy';

/** 看板模型与组件直接从本模块取用的放置判定接口（定义见 state/policy.ts）。 */
export {
  POLICY_DENIED_REASON,
  isPolicyLockReason,
  useLocalPlacementResolver,
  type LocalPlacementResolver,
} from './policy';

/** 探针清单与探针 store（定义见 state/probe.ts，只被懒加载的算力池 / 初始化向导使用）。 */
export {
  PROBE_MODE_LABEL,
  liveProbeTargets,
  lockedExecutables,
  resetProbeStore,
  sanitizeProbeExecutables,
  useProbeStore,
  type LiveProbeScope,
  type ProbeActions,
  type ProbeMode,
  type ProbeRun,
  type ProbeSnapshot,
  type ProbeStore,
} from './probe';

export type NodeTone = 'ok' | 'run' | 'warn' | 'err' | 'idle';

export interface NodeSummary {
  tone: NodeTone;
  /** 按钮上的短文案，如「节点 2/2 在线」。 */
  label: string;
  /** 悬停提示：逐个节点的状态。 */
  detail: string;
  total: number;
  online: number;
  offline: number;
  unknown: number;
  running: number;
}

/** 节点所在传输的名称：本机显示「本机」，其余显示配置中的传输 ID（不做写死映射）。 */
function runnerName(runner: string): string {
  return runner === 'local' ? '本机' : runner;
}

function describeNode(node: NodeStatus): string {
  const state = !node.enabled
    ? '未启用'
    : node.online === true
      ? '在线'
      : node.online === false
        ? '离线'
        : '未记录';
  const running = node.runningSpans > 0 ? ` · 运行 ${node.runningSpans}` : '';
  return `${node.display}（${runnerName(node.runner)}）：${state}${running}`;
}

export function summarizeNodes(
  nodes: readonly NodeStatus[] | null,
  error: AppError | null = null,
): NodeSummary {
  if (error) {
    return {
      tone: 'warn',
      label: '节点状态未知',
      detail: `node_status 失败：${error.code} · ${error.message}`,
      total: 0,
      online: 0,
      offline: 0,
      unknown: 0,
      running: 0,
    };
  }
  if (nodes === null) {
    return {
      tone: 'idle',
      label: '节点 …',
      detail: '正在读取算力节点状态…',
      total: 0,
      online: 0,
      offline: 0,
      unknown: 0,
      running: 0,
    };
  }
  const enabled = nodes.filter((node) => node.enabled);
  const online = enabled.filter((node) => node.online === true).length;
  const offline = enabled.filter((node) => node.online === false).length;
  const unknown = enabled.length - online - offline;
  const running = enabled.reduce((sum, node) => sum + Math.max(0, node.runningSpans), 0);
  const total = enabled.length;

  let tone: NodeTone;
  if (total === 0) tone = 'idle';
  else if (running > 0) tone = 'run';
  else if (offline > 0) tone = offline === total ? 'err' : 'warn';
  else if (online === total) tone = 'ok';
  else tone = 'idle';

  const label =
    total === 0
      ? '无可用节点'
      : `节点 ${online}/${total} 在线${running > 0 ? ` · 运行 ${running}` : ''}`;
  const detail = nodes.length === 0 ? '未配置任何算力节点' : nodes.map(describeNode).join('\n');
  return { tone, label, detail, total, online, offline, unknown, running };
}

export interface NodeStatusState {
  nodes: NodeStatus[] | null;
  error: AppError | null;
  summary: NodeSummary;
  refresh: () => void;
}

/**
 * enabled = boot 已就绪（避免在后端不可用时反复报错）。
 * FE-09：不再自持一份节点状态、也不自行订阅 `node:status`——数据取自 cliStatus store（node_status 快照 +
 * 全局事件桥的整表替换），与侧栏胶囊、看板、算力池同源；refresh = 强制重读 cli_status + node_status。
 */
export function useNodeStatus(enabled: boolean): NodeStatusState {
  const nodes = useCliStatusStore((state) => state.nodes);
  const error = useCliStatusStore((state) => state.nodesError);

  useEffect(() => {
    if (enabled) void useCliStatusStore.getState().load();
  }, [enabled]);

  const refresh = useCallback(() => {
    void useCliStatusStore.getState().load({ force: true });
  }, []);
  const summary = useMemo(() => summarizeNodes(nodes, error), [nodes, error]);
  return { nodes, error, summary, refresh };
}

/* ═══════════════════════ 传输方式（中立） ═══════════════════════ */

/** 中立的传输方式标签（与设备页同口径）：本机 / SSH / 局域网 / 其余外部传输统称扩展通道。 */
export function transportKindLabel(runner: string): string {
  switch (runner) {
    case 'local':
      return '本机';
    case 'ssh':
      return 'SSH';
    case 'lan':
      return '局域网';
    default:
      return '扩展通道';
  }
}

/**
 * 远端传输 ID 集合（只用于识别，不展示）：配置中的非本机 runner 与节点上报的非本机 runner，不注入任何写死的通道。
 * 这些 ID 在 cli_status 中以通道行出现，不属于本机 CLI。
 */
export function remoteTransportIds(
  runners: readonly Pick<RunnerView, 'id'>[] | null | undefined,
  nodes: readonly Pick<NodeStatus, 'runner'>[] | null | undefined = null,
): Set<string> {
  const ids = new Set<string>();
  for (const runner of runners ?? []) if (runner.id !== 'local') ids.add(runner.id);
  for (const node of nodes ?? []) if (node.runner !== 'local') ids.add(node.runner);
  return ids;
}

/* ═══════════════════════ 本机 CLI 执行器 ═══════════════════════ */

/** 逐个工具的本机放置判定（state/policy.ts · localPlacementResolver / useLocalPlacementResolver）。 */
export type LocalAccess = LocalPlacementResolver;

export type ExecutorTone = 'ok' | 'run' | 'warn' | 'err' | 'idle' | 'lock';

export interface ExecutorRow {
  id: string;
  display: string;
  /** cli_status 中的行（没有则为 null：快照里配置了但后端未报告）。 */
  status: CliStatus | null;
  /** aliases_snapshot.executables 中的配置（快照未就绪时为 null）。 */
  config: ExecutableView | null;
  /** 配置是否启用（快照未就绪时按启用处理）。 */
  enabled: boolean;
  /** 本机禁用（安全策略或后端配置）。 */
  locked: boolean;
  /** 锁定原因（后端原文；安全策略禁止时为 POLICY_DENIED_REASON）。 */
  lockReason: string | null;
  /** 锁定是否来自安全策略（放置规则禁止，或后端报告的策略锁定原因）。 */
  policyLocked: boolean;
  tone: ExecutorTone;
  stateLabel: string;
}

/**
 * 本机是否锁定（纯函数）。policy = 该工具的放置规则判定：true 允许 / false 禁止 / null 未就绪（只看后端状态）。
 * 策略已允许而后端仍带策略锁定原因（旧推送）时视为已解除。
 */
export function isLocallyLocked(
  status: (Pick<CliStatus, 'localEnabled'> & Partial<Pick<CliStatus, 'disabledReason'>>) | null | undefined,
  config: (Pick<ExecutableView, 'localEnabled'> & Partial<Pick<ExecutableView, 'localDisabledReason'>>) | null | undefined,
  policy: boolean | null = null,
): boolean {
  if (policy === false) return true;
  const lockedBy = (enabled: boolean | undefined, reason: string | null | undefined): boolean =>
    enabled === false && !(policy === true && isPolicyLockReason(reason));
  return lockedBy(status?.localEnabled, status?.disabledReason) || lockedBy(config?.localEnabled, config?.localDisabledReason);
}

function stateOf(status: CliStatus | null): { tone: ExecutorTone; label: string } {
  if (status === null) return { tone: 'idle', label: '未记录' };
  const running = Math.max(0, status.runningSpans);
  switch (status.state) {
    case 'ready':
      return running > 0 ? { tone: 'run', label: `运行 ${running}` } : { tone: 'ok', label: '就绪' };
    case 'missing':
      return { tone: 'err', label: '未找到' };
    case 'error':
      return { tone: 'err', label: status.proxyEnv === 'missing' ? '缺代理' : '异常' };
    default:
      return { tone: 'idle', label: '未探测' };
  }
}

function executorRow(
  id: string,
  status: CliStatus | null,
  config: ExecutableView | null,
  policy: boolean | null,
): ExecutorRow {
  const enabled = config ? config.enabled : true;
  const locked = isLocallyLocked(status, config, policy);
  const backendReason = status?.disabledReason ?? config?.localDisabledReason ?? null;
  const lockReason = !locked ? null : policy === false ? POLICY_DENIED_REASON : backendReason;
  const policyLocked = locked && (policy === false || isPolicyLockReason(backendReason));
  const display = status?.display ?? config?.display ?? id;
  const base = { id, display, status, config, enabled, locked, lockReason, policyLocked };

  if (!enabled) return { ...base, tone: 'idle', stateLabel: '未启用' };
  if (locked) {
    const reason = isPolicyLockReason(lockReason) ? '安全策略' : lockReason;
    return { ...base, tone: 'lock', stateLabel: `已禁用${reason ? ` · ${reason}` : ''}` };
  }
  const state = stateOf(status);
  return { ...base, tone: state.tone, stateLabel: state.label };
}

/**
 * cli_status × executables → 本机执行器行（纯函数）。顺序：cli_status 的顺序，其后是快照中有、cli_status 未报告的条目。
 * 远端传输（remoteTransportIds(runners, nodes)：配置或节点上报的非本机 runner）不在此表；只持有 node_status 的调用方
 * （如看板模型）传 nodes 即可剔除传输通道行。access 缺省 = 策略未就绪（只看后端状态）；组件内用
 * useLocalPlacementResolver()，非 React 场景用 readLocalPlacementResolver()。
 */
export function buildLocalExecutorRows(
  cli: readonly CliStatus[] | null,
  executables: readonly ExecutableView[] | null,
  access: LocalAccess | null = null,
  runners: readonly Pick<RunnerView, 'id'>[] | null = null,
  nodes: readonly Pick<NodeStatus, 'runner'>[] | null = null,
): ExecutorRow[] {
  const transports = remoteTransportIds(runners, nodes);
  const statuses = (cli ?? []).filter((item) => !transports.has(item.executable));
  const configs = (executables ?? []).filter((item) => !transports.has(item.id));
  const ids = [...new Set([...statuses.map((item) => item.executable), ...configs.map((item) => item.id)])];
  return ids.map((id) =>
    executorRow(
      id,
      statuses.find((item) => item.executable === id) ?? null,
      configs.find((item) => item.id === id) ?? null,
      access ? access(id) : null,
    ),
  );
}

/* ═══════════════════════ 远端传输行 ═══════════════════════ */

export interface RemoteTransportRow {
  /** 传输 ID（runner）。 */
  id: string;
  /** 中立的传输方式标签（SSH / 局域网 / 扩展通道）。 */
  kind: string;
  /** 配置中的展示名（没有配置时为传输 ID）。 */
  display: string;
  /** 配置中的启用态（配置中没有该传输 = null）。 */
  enabled: boolean | null;
  /** cli_status 中的通道行（没有 = null）。 */
  status: CliStatus | null;
  tone: NodeTone;
  stateLabel: string;
  version: string | null;
  resolvedPath: string | null;
  detail: string | null;
  lastProbeAt: number | null;
  runningSpans: number;
  nodes: NodeStatus[];
  nodesEnabled: number;
  nodesOnline: number;
}

function latest(values: readonly (number | null)[]): number | null {
  const known = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  return known.length > 0 ? Math.max(...known) : null;
}

/**
 * 远端传输行（纯函数）：配置中的非本机 runner 在前，其后是只出现在节点上报中的传输。
 * 状态：未启用 → idle；有通道行 → 按通道状态；否则按已启用节点的在线情况；都没有 → 未记录。
 */
export function describeRemoteTransports(
  cli: readonly CliStatus[] | null,
  runners: readonly RunnerView[] | null,
  nodes: readonly NodeStatus[] | null,
): RemoteTransportRow[] {
  const ids: string[] = [];
  const add = (id: string): void => {
    if (id !== 'local' && !ids.includes(id)) ids.push(id);
  };
  for (const runner of runners ?? []) add(runner.id);
  for (const node of nodes ?? []) add(node.runner);

  return ids.map((id): RemoteTransportRow => {
    const runner = runners?.find((item) => item.id === id) ?? null;
    const status = cli?.find((item) => item.executable === id) ?? null;
    const own = (nodes ?? []).filter((node) => node.runner === id);
    const active = own.filter((node) => node.enabled);
    const online = active.filter((node) => node.online === true).length;
    const offline = active.filter((node) => node.online === false).length;
    const running = Math.max(
      0,
      status ? status.runningSpans : active.reduce((sum, node) => sum + Math.max(0, node.runningSpans), 0),
    );
    const enabled = runner ? runner.enabled : null;

    let tone: NodeTone;
    let stateLabel: string;
    if (enabled === false) {
      tone = 'idle';
      stateLabel = '未启用';
    } else if (status !== null) {
      const state = stateOf(status);
      tone = state.tone === 'lock' ? 'idle' : state.tone;
      stateLabel = state.label;
    } else if (active.length === 0) {
      tone = 'idle';
      stateLabel = '未记录';
    } else if (online > 0) {
      tone = running > 0 ? 'run' : online === active.length ? 'ok' : 'warn';
      stateLabel = `在线 ${online}/${active.length}`;
    } else if (offline === active.length) {
      tone = 'err';
      stateLabel = '离线';
    } else {
      tone = 'idle';
      stateLabel = '未记录';
    }

    return {
      id,
      kind: transportKindLabel(id),
      display: runner?.display ?? id,
      enabled,
      status,
      tone,
      stateLabel,
      version: status?.version ?? null,
      resolvedPath: status?.resolvedPath ?? null,
      detail: status?.detail ?? null,
      lastProbeAt: status?.lastProbeAt ?? latest(own.map((node) => node.lastProbeAt)),
      runningSpans: running,
      nodes: own,
      nodesEnabled: active.length,
      nodesOnline: online,
    };
  });
}
