/**
 * 算力节点状态（FE-02 · TopBar 节点状态入口；FE-07 · NodesModal 算力池页）。
 *
 * FE-02：
 * - 数据：boot 完成后调用一次 node_status，之后由 `node:status` 事件整表替换（探活完成或节点状态变化时推送）。
 *   FE-09：节点数据统一存放在 cliStatus store，事件由壳层全局事件桥只订阅一次（useNodeStatus 只读该 store）。
 * - 摘要只统计 enabled 的节点：online = true 计为在线，false 计为离线，null（未探测）计为未记录。
 *   语气：有运行中的 span → run；有离线 → warn（全部离线 → err）；全部在线 → ok；尚无探测结果 → idle。
 *
 * FE-07（CP §8.3 FE-07 · 定稿 §9.1 FE-07）：
 * - 本机 CLI 执行器行（buildExecutorRows）：cli_status × aliases_snapshot.executables 合并；mac-bridge 单独作为传输行。
 * - U-01：`localEnabled === false`（或纵深防御名单 U01_LOCKED_EXECUTABLES 中的 claude）一律锁定：显示「已禁用 · U-01」，
 *   不进入任何 live 探针清单（liveProbeTargets / sanitizeProbeExecutables 双重过滤），前端永不提供本机启用入口。
 * - mac-bridge 传输行（describeBridge）：runners.mac-bridge 可用态 + cli_status 的 node 解析路径 / 版本 / doctor /
 *   最近探活 + node_status 远端节点在线数。scriptPath 取自 resolvedPath（脚本形态）或 detail 中的 `scriptPath <path>`
 *   标注（FE-07 提议，见 describeBridge）。
 * - 探针（useProbeStore）：「一键复检」= cli_probe({ live: false })，免确认；live 探针只能经 probeLive(scope, executables)
 *   发起——调用方（LiveProbeConfirm）必须先取得用户的显式二次确认；scope = 'local' 永不包含 mac-bridge。
 *   探测完成后强制重读 cli_status + node_status（后端同时会推 `cli:status` / `node:status`，两者幂等）。
 */

import { useCallback, useEffect, useMemo } from 'react';
import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import type {
  CliProbeReq,
  CliProbeResult,
  CliStatus,
  ExecutableView,
  NodeStatus,
  RunnerView,
} from '../ipc/types';
import { useAliasesStore } from './aliases';
import { useCliStatusStore } from './cliStatus';
import { ANTHROPIC_ONLY_EXECUTABLES, isPolicyLockReason, readAllowLocalAnthropic } from './policy';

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

const RUNNER_LABEL: Record<NodeStatus['runner'], string> = {
  local: '本机',
  'mac-bridge': 'mac-bridge',
};

function describeNode(node: NodeStatus): string {
  const state = !node.enabled
    ? '未启用'
    : node.online === true
      ? '在线'
      : node.online === false
        ? '离线'
        : '未记录';
  const running = node.runningSpans > 0 ? ` · 运行 ${node.runningSpans}` : '';
  return `${node.display}（${RUNNER_LABEL[node.runner] ?? node.runner}）：${state}${running}`;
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

/* ═══════════════════════ FE-07 · 算力池：本机 CLI 执行器 ═══════════════════════ */

/** mac-bridge 在 cli_status 中以 executable = 'mac-bridge' 出现，算力池中单独作为传输行展示。 */
export const BRIDGE_EXECUTABLE = 'mac-bridge';

/**
 * 仅支持 Anthropic 的本机 CLI（V1.1：由安全策略决定是否允许本机运行，不再前端写死禁止）。
 * 策略未就绪或不允许时，无论 cli_status / 快照怎么写都按锁定处理（纵深防御）；策略允许时以后端的
 * localEnabled / localDisabledReason 为准（仅因策略而锁定的旧记录视为已解除，等待后端推送刷新）。
 */
export const U01_LOCKED_EXECUTABLES: readonly string[] = ANTHROPIC_ONLY_EXECUTABLES;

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
  /** U-01 等策略锁：本机禁用。 */
  locked: boolean;
  /** 锁定原因（如 'U-01'）。 */
  lockReason: string | null;
  /** 远端可执行的 bridgeAgent（如 claude 经 mac-bridge）。 */
  bridgeAgent: string | null;
  tone: ExecutorTone;
  stateLabel: string;
}

/**
 * 本机是否锁定。allowLocalAnthropic：当前安全策略是否允许本机运行仅支持 Anthropic 的工具
 * （缺省 false / null = 策略未就绪，按不允许处理）。
 */
export function isLocallyLocked(
  id: string,
  status: (Pick<CliStatus, 'localEnabled'> & Partial<Pick<CliStatus, 'disabledReason'>>) | null | undefined,
  config: (Pick<ExecutableView, 'localEnabled'> & Partial<Pick<ExecutableView, 'localDisabledReason'>>) | null | undefined,
  allowLocalAnthropic: boolean | null = false,
): boolean {
  const allowed = allowLocalAnthropic === true;
  if (U01_LOCKED_EXECUTABLES.includes(id) && !allowed) return true;
  const lockedBy = (enabled: boolean | undefined, reason: string | null | undefined): boolean =>
    enabled === false && !(allowed && isPolicyLockReason(reason));
  return lockedBy(status?.localEnabled, status?.disabledReason) || lockedBy(config?.localEnabled, config?.localDisabledReason);
}

function lockReasonOf(id: string, status: CliStatus | null, config: ExecutableView | null): string | null {
  return (
    status?.disabledReason ??
    config?.localDisabledReason ??
    (U01_LOCKED_EXECUTABLES.includes(id) ? 'U-01' : null)
  );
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

/**
 * cli_status × executables → 执行器行（纯函数）。顺序：cli_status 的顺序，其后是快照中有、cli_status 未报告的条目；
 * mac-bridge 不在此表（见 describeBridge）。
 */
export function buildExecutorRows(
  cli: readonly CliStatus[] | null,
  executables: readonly ExecutableView[] | null,
  allowLocalAnthropic: boolean | null = false,
): ExecutorRow[] {
  const statuses = (cli ?? []).filter((item) => item.executable !== BRIDGE_EXECUTABLE);
  const configs = (executables ?? []).filter((item) => item.id !== BRIDGE_EXECUTABLE);
  const ids = [...new Set([...statuses.map((item) => item.executable), ...configs.map((item) => item.id)])];

  return ids.map((id): ExecutorRow => {
    const status = statuses.find((item) => item.executable === id) ?? null;
    const config = configs.find((item) => item.id === id) ?? null;
    const enabled = config ? config.enabled : true;
    const locked = isLocallyLocked(id, status, config, allowLocalAnthropic);
    const lockReason = locked ? lockReasonOf(id, status, config) : null;
    const display = status?.display ?? config?.display ?? id;
    const base = { id, display, status, config, enabled, locked, lockReason, bridgeAgent: config?.bridgeAgent ?? null };

    if (!enabled) return { ...base, tone: 'idle', stateLabel: '未启用' };
    if (locked) {
      return { ...base, tone: 'lock', stateLabel: `已禁用${lockReason ? ` · ${lockReason}` : ''}` };
    }
    const state = stateOf(status);
    return { ...base, tone: state.tone, stateLabel: state.label };
  });
}

/* ═══════════════════════ FE-07 · mac-bridge 传输行 ═══════════════════════ */

export interface BridgeTransport {
  status: CliStatus | null;
  runner: RunnerView | null;
  /** runners.mac-bridge.enabled（快照未就绪 = null）。 */
  runnerEnabled: boolean | null;
  tone: NodeTone;
  stateLabel: string;
  /** node 解析路径（cli_status.resolvedPath 为可执行文件时）。 */
  nodePath: string | null;
  /** node 版本（cli_status.version）。 */
  nodeVersion: string | null;
  /** bridge.mjs 路径（resolvedPath 为脚本，或 detail 中的 `scriptPath <path>` 标注）。 */
  scriptPath: string | null;
  /** doctor 结果（detail 去掉 scriptPath 标注后的部分）。 */
  doctor: string | null;
  lastProbeAt: number | null;
  runningSpans: number;
  remoteNodes: NodeStatus[];
  remoteEnabled: number;
  remoteOnline: number;
}

const SCRIPT_PATH_RE = /\.(?:m|c)?js$/i;
/** FE-07 提议：mac-bridge 行的 detail 可用「scriptPath <路径>」标注脚本位置（与 doctor 摘要并列）。 */
const SCRIPT_IN_DETAIL_RE = /\s*[·|，,；;]?\s*scriptPath[\s:：=]+([^\s，,；;（）()]+\.(?:m|c)?js)/i;

export function parseBridgeDetail(detail: string | null): { scriptPath: string | null; doctor: string | null } {
  if (detail === null || detail.trim() === '') return { scriptPath: null, doctor: null };
  const match = SCRIPT_IN_DETAIL_RE.exec(detail);
  if (!match) return { scriptPath: null, doctor: detail.trim() };
  const doctor = detail.replace(match[0], '').trim();
  return { scriptPath: match[1], doctor: doctor === '' ? null : doctor };
}

export function describeBridge(
  cli: readonly CliStatus[] | null,
  runners: readonly RunnerView[] | null,
  nodes: readonly NodeStatus[] | null,
): BridgeTransport {
  const status = cli?.find((item) => item.executable === BRIDGE_EXECUTABLE) ?? null;
  const runner = runners?.find((item) => item.id === 'mac-bridge') ?? null;
  const runnerEnabled = runners === null ? null : runner !== null && runner.enabled;
  const remoteNodes = (nodes ?? []).filter((node) => node.runner === 'mac-bridge');
  const remoteEnabled = remoteNodes.filter((node) => node.enabled).length;
  const remoteOnline = remoteNodes.filter((node) => node.enabled && node.online === true).length;

  const resolved = status?.resolvedPath ?? null;
  const scriptLike = resolved !== null && SCRIPT_PATH_RE.test(resolved);
  const parsed = parseBridgeDetail(status?.detail ?? null);

  let tone: NodeTone;
  let stateLabel: string;
  if (runnerEnabled === false) {
    tone = 'idle';
    stateLabel = '未启用';
  } else if (status === null) {
    tone = 'idle';
    stateLabel = '未记录';
  } else {
    const running = Math.max(0, status.runningSpans);
    switch (status.state) {
      case 'ready':
        tone = running > 0 ? 'run' : 'ok';
        stateLabel = running > 0 ? `运行 ${running}` : '就绪';
        break;
      case 'missing':
        tone = 'err';
        stateLabel = '未找到';
        break;
      case 'error':
        tone = 'err';
        stateLabel = '异常';
        break;
      default:
        tone = 'idle';
        stateLabel = '未探测';
    }
  }

  return {
    status,
    runner,
    runnerEnabled,
    tone,
    stateLabel,
    nodePath: scriptLike ? null : resolved,
    nodeVersion: status?.version ?? null,
    scriptPath: scriptLike ? resolved : parsed.scriptPath,
    doctor: parsed.doctor,
    lastProbeAt: status?.lastProbeAt ?? null,
    runningSpans: Math.max(0, status?.runningSpans ?? 0),
    remoteNodes,
    remoteEnabled,
    remoteOnline,
  };
}

/* ═══════════════════════ FE-07 · 探针清单（U-01 双重过滤） ═══════════════════════ */

export type LiveProbeScope = 'local' | 'remote';

/**
 * 去掉一切本机锁定的 CLI（U-01：claude 永不进入任何探针清单），去重并保持顺序。
 * mac-bridge 是传输通道（node + bridge.mjs），不受本机 CLI 锁约束，但同样要求 localEnabled !== false。
 */
export function sanitizeProbeExecutables(
  list: readonly string[],
  cli: readonly CliStatus[] | null,
  executables: readonly ExecutableView[] | null,
  allowLocalAnthropic: boolean | null = false,
): string[] {
  const out: string[] = [];
  for (const id of list) {
    if (typeof id !== 'string' || id === '' || out.includes(id)) continue;
    const status = cli?.find((item) => item.executable === id) ?? null;
    const config = executables?.find((item) => item.id === id) ?? null;
    if (isLocallyLocked(id, status, config, allowLocalAnthropic)) continue;
    if (config && !config.enabled) continue;
    out.push(id);
  }
  return out;
}

/**
 * live 探针目标：local = 已启用、未锁定且 cli_status 已报告的本机 CLI（如 agy / codex）；
 * remote = local + mac-bridge（runners.mac-bridge 未禁用且 cli_status 已报告时）。
 */
export function liveProbeTargets(
  scope: LiveProbeScope,
  cli: readonly CliStatus[] | null,
  executables: readonly ExecutableView[] | null,
  runners: readonly RunnerView[] | null = null,
  allowLocalAnthropic: boolean | null = false,
): string[] {
  const local = buildExecutorRows(cli, executables, allowLocalAnthropic)
    .filter((row) => row.enabled && !row.locked && row.status !== null)
    .map((row) => row.id);
  const targets = [...local];
  if (scope === 'remote') {
    const bridge = describeBridge(cli, runners, null);
    if (bridge.status !== null && bridge.runnerEnabled !== false) targets.push(BRIDGE_EXECUTABLE);
  }
  return sanitizeProbeExecutables(targets, cli, executables, allowLocalAnthropic);
}

/** 本机锁定（且配置启用）的 CLI：确认面板中列为「不在范围」。 */
export function lockedExecutables(
  cli: readonly CliStatus[] | null,
  executables: readonly ExecutableView[] | null,
  allowLocalAnthropic: boolean | null = false,
): string[] {
  return buildExecutorRows(cli, executables, allowLocalAnthropic)
    .filter((row) => row.locked && row.enabled)
    .map((row) => row.id);
}

/* ═══════════════════════ FE-07 · 探针 store ═══════════════════════ */

export type ProbeMode = 'passive' | 'live-local' | 'live-remote';

export const PROBE_MODE_LABEL: Readonly<Record<ProbeMode, string>> = {
  passive: '免费体检',
  'live-local': '实测连通 · 仅本机',
  'live-remote': '实测连通 · 含远端 Mac',
};

export interface ProbeRun {
  mode: ProbeMode;
  request: CliProbeReq;
  results: CliProbeResult[];
  startedAt: number;
  /** 前端测得的往返耗时（含 IPC）。 */
  elapsedMs: number;
}

export interface ProbeSnapshot {
  running: ProbeMode | null;
  last: ProbeRun | null;
  error: AppError | null;
  errorMode: ProbeMode | null;
}

export interface ProbeActions {
  /** 一键复检：cli_probe({ live: false })，免确认。返回是否成功发起并完成。 */
  probePassive(): Promise<boolean>;
  /**
   * live 探针：调用方必须已取得用户的显式二次确认。executables 会再次经 sanitizeProbeExecutables 过滤
   * （U-01：claude 永远被剔除），scope = 'local' 时剔除 mac-bridge；过滤后为空则不发起任何调用。
   */
  probeLive(scope: LiveProbeScope, executables: readonly string[]): Promise<boolean>;
}

export type ProbeStore = ProbeSnapshot & ProbeActions;

const PROBE_INITIAL: ProbeSnapshot = { running: null, last: null, error: null, errorMode: null };

function attemptCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

export const useProbeStore = create<ProbeStore>()((set, get) => {
  async function run(mode: ProbeMode, request: CliProbeReq): Promise<boolean> {
    if (get().running !== null) return false;
    set({ running: mode, error: null, errorMode: null });
    const startedAt = Date.now();
    const t0 = monotonicNow();
    try {
      const results = await attemptCall(() => ipc.cliProbe(request));
      set({
        running: null,
        last: {
          mode,
          request,
          results: Array.isArray(results) ? results : [],
          startedAt,
          elapsedMs: Math.max(0, Math.round(monotonicNow() - t0)),
        },
      });
      // 探测更新了 lastProbeAt / 状态：重读快照（与 cli:status / node:status 事件幂等）
      void useCliStatusStore.getState().load({ force: true });
      return true;
    } catch (error) {
      set({ running: null, error: toAppError(error), errorMode: mode });
      return false;
    }
  }

  return {
    ...PROBE_INITIAL,

    probePassive: () => run('passive', { live: false }),

    probeLive: (scope, executables) => {
      const cli = useCliStatusStore.getState().cli;
      const config = useAliasesStore.getState().snapshot?.executables ?? null;
      let list = sanitizeProbeExecutables(executables, cli, config, readAllowLocalAnthropic());
      if (scope === 'local') list = list.filter((id) => id !== BRIDGE_EXECUTABLE);
      if (list.length === 0) return Promise.resolve(false);
      return run(scope === 'local' ? 'live-local' : 'live-remote', { live: true, executables: list });
    },
  };
});

/** 测试隔离。 */
export function resetProbeStore(): void {
  useProbeStore.setState(PROBE_INITIAL);
}
