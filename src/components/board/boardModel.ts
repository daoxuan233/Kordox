/**
 * WorkBoard M1 子集的派生模型（FE-08 · CP §8.3 FE-08 · 定稿 §9.1 FE-08；V1.2 · 中立传输与通用放置规则）：
 * 全部为纯函数，组件只负责渲染。
 *
 * - CLI 状态矩阵（buildCliCards）：本机执行器行经 state/nodes 的 buildLocalExecutorRows 统一判定（与算力池同一口径；
 *   传入 runners / nodes 即剔除远端传输在 cli_status 中的通道行）。固定槽位（LOCAL_PILL_EXECUTABLES：agy / codex）
 *   始终在位（数据未到时显示读取中 / 未记录，矩阵不跳动），其后是 cli_status 报告的其他本机 CLI；
 *   本机锁定的 CLI（安全策略的放置规则禁止，或后端报告 localEnabled = false）只以「锁定卡」出现——不提供任何启用 /
 *   探测入口，活跃 span 与最近探活记为「不适用」，也不计入本机活跃 span 合计；策略锁定的原因统一显示为「安全策略」
 *   （isPolicyLockReason）。其后是远端传输卡（describeRemoteTransports：中立的传输方式与节点在线数，不注入写死的通道）
 *   与按工具汇总的远端算力池卡（remotePill：可承载该工具的任意远端节点，不绑定传输插件或节点 ID）。
 * - 节点状态矩阵（buildNodeRows）：node_status 逐行投影（启用态 / 在线 / 支持 Agent / 传输方式 / 活跃 span / 最近探活），
 *   online = null →「未记录」；本机节点上被放置规则禁止的 agent 标为锁定。
 * - 活跃 span 统计（computeActiveSpanStats）：会话侧来自 session_list（activeSpanCount / status），执行侧来自
 *   cli_status.runningSpans（仅未锁定的本机 CLI）与 node_status.runningSpans（任意远端节点）。
 *   数据未就绪时为 null（显示「未记录」），**绝不以 0 代替**（C-04）。
 * - 当前会话活跃 span（buildActiveSpanRows）：状态点按 CP §8.4 映射；文件 / MCP / Skill 计数来自本次运行期间收到的
 *   `run:agent-event`（SpanView 不携带工具事件），没有记录时为 null，渲染时再结合 parserCaps 走三态。
 */

import type { AppError } from '../../ipc/errors';
import {
  isActiveSpanState,
  type CliStatus,
  type NodeStatus,
  type RunnerKind,
  type RunnerView,
  type SessionSummary,
  type SpanState,
  type SpanView,
  type TurnView,
} from '../../ipc/types';
import type { SpanLive } from '../../state/chat';
import {
  LOCAL_PILL_EXECUTABLES,
  agentLabel,
  isRemoteNode,
  remoteAgents,
  remoteNodesFor,
  remotePill,
} from '../../state/cliStatus';
import {
  buildLocalExecutorRows,
  describeRemoteTransports,
  isPolicyLockReason,
  transportKindLabel,
  type ExecutorRow,
  type LocalPlacementResolver,
  type RemoteTransportRow,
} from '../../state/nodes';

export type BoardTone = 'ok' | 'run' | 'warn' | 'err' | 'idle' | 'lock';

/** 状态点 class（与 layout.css `.dot` 一致；run 带脉冲，lock 用信号色）。 */
export const TONE_DOT: Readonly<Record<BoardTone, string>> = {
  ok: 'ok',
  run: 'run pulse',
  warn: 'warn',
  err: 'err',
  idle: 'idle',
  lock: 'idle',
};

/** 状态胶囊 class（layout.css `.pill-badge`）。 */
export const TONE_BADGE: Readonly<Record<BoardTone, string>> = {
  ok: 'ok',
  run: 'run',
  warn: 'warn',
  err: 'err',
  idle: '',
  lock: 'sig',
};

/** 不适用（本机锁定的 CLI 不计活跃 span、不探活）。 */
export const NOT_APPLICABLE = 'n/a' as const;
export type NotApplicable = typeof NOT_APPLICABLE;

/** 卡片种类：本机 CLI / 本机锁定 / 远端传输通道 / 远端算力池（按工具）。 */
export type CliCardKind = 'local' | 'locked' | 'transport' | 'remote';

export interface CliCardModel {
  key: string;
  kind: CliCardKind;
  /** 卡片编号：本机 CLI-0n、远端 RT-0n（传输通道在前，算力池在后）。 */
  index: string;
  name: string;
  sub: string;
  tone: BoardTone;
  stateLabel: string;
  /** 读数行（版本 / agents）；null =「未记录」。 */
  readingLabel: string;
  reading: string | null;
  /** 活跃 span：数字 = 真实计数（含 0）；null =「未记录」；'n/a' = 不适用。 */
  running: number | null | NotApplicable;
  /** 最近探活：毫秒时间戳；null =「未记录」；'n/a' = 不适用（本机锁定：不探测）。 */
  lastProbeAt: number | null | NotApplicable;
  note: string | null;
}

export interface BoardErrors {
  cli?: AppError | null;
  nodes?: AppError | null;
}

/** 安全策略锁定的展示原因（策略拒绝原因的原文不直接呈现）。 */
export const POLICY_LOCK_LABEL = '安全策略';

const POLICY_LOCK_NOTE =
  '当前安全策略不允许在本机运行该工具：本机不探测、不调用（包括 --version）；可在「设备与模型 → 安全策略」中调整，或经可承载它的远端设备运行。';

/** 远端传输卡的 key（与本机 CLI 的 executable 命名空间隔开；timelineModel 的「绑定任务」按同一 key 归属）。 */
export function transportCardKey(transport: string): string {
  return `transport:${transport}`;
}

/** 锁定原因的展示文案：安全策略拒绝 → 「安全策略」；其余为后端原文；没有原因 → null。 */
export function lockReasonLabel(reason: string | null | undefined): string | null {
  if (isPolicyLockReason(reason)) return POLICY_LOCK_LABEL;
  return reason ? reason : null;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function sumRunning(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + Math.max(0, Number.isFinite(value) ? value : 0), 0);
}

function nodeStateWord(node: NodeStatus): string {
  if (!node.enabled) return '未启用';
  return node.online === true ? '在线' : node.online === false ? '离线' : '未记录';
}

function missingLocalCard(id: string, index: string, cli: readonly CliStatus[] | null, error: AppError | null): CliCardModel {
  const base = {
    key: id,
    kind: 'local' as const,
    index,
    name: id,
    sub: '本机 CLI · LocalCliRunner',
    readingLabel: '版本',
    reading: null,
    running: null,
    lastProbeAt: null,
  };
  if (error) return { ...base, tone: 'warn', stateLabel: '状态未知', note: `cli_status 读取失败（${error.code}）` };
  if (cli === null) return { ...base, tone: 'idle', stateLabel: '读取中…', note: null };
  return { ...base, tone: 'idle', stateLabel: '未记录', note: 'cli_status 中没有该 CLI' };
}

function localCard(row: ExecutorRow, index: string): CliCardModel {
  const status = row.status;
  return {
    key: row.id,
    kind: 'local',
    index,
    name: row.id,
    sub: row.display,
    tone: row.tone,
    stateLabel: row.stateLabel,
    readingLabel: '版本',
    reading: status?.version ?? null,
    running: status ? Math.max(0, status.runningSpans) : null,
    lastProbeAt: status?.lastProbeAt ?? null,
    note: status?.detail ?? null,
  };
}

/** 本机锁定卡（row.locked）：策略锁定（row.policyLocked）不探测、不调用；后端停用只说明原因。均不提供启用入口。 */
function lockedCard(row: ExecutorRow, index: string): CliCardModel {
  const reason = lockReasonLabel(row.lockReason);
  return {
    key: row.id,
    kind: 'locked',
    index,
    name: row.id,
    sub: row.display,
    tone: 'lock',
    stateLabel: `已禁用${reason ? ` · ${reason}` : ''}`,
    readingLabel: '本机',
    reading: row.policyLocked ? '不探测 · 不调用' : '本机禁用',
    running: NOT_APPLICABLE,
    lastProbeAt: NOT_APPLICABLE,
    note: row.policyLocked ? POLICY_LOCK_NOTE : `本机禁用（${reason ?? '后端已停用该工具'}），不提供启用入口。`,
  };
}

/** 远端传输卡（describeRemoteTransports 的一行）。 */
function transportCard(
  row: RemoteTransportRow,
  index: string,
  cli: readonly CliStatus[] | null,
  nodes: readonly NodeStatus[] | null,
  cliError: AppError | null,
): CliCardModel {
  const base = {
    key: transportCardKey(row.id),
    kind: 'transport' as const,
    index,
    name: row.display,
    sub: `远端传输 · ${row.kind}`,
    readingLabel: '版本',
    reading: row.version,
    // 通道行与节点状态都未读到时为「未记录」，不以 0 代替（C-04）
    running: row.status !== null || nodes !== null ? row.runningSpans : null,
    lastProbeAt: row.lastProbeAt,
    note: nodes === null ? null : `远端节点 ${row.nodesOnline}/${row.nodesEnabled} 在线`,
  };
  if (row.status === null && cliError) {
    return { ...base, tone: 'warn', stateLabel: '状态未知', note: `cli_status 读取失败（${cliError.code}）` };
  }
  if (row.status === null && cli === null) return { ...base, tone: 'idle', stateLabel: '读取中…' };
  return { ...base, tone: row.tone, stateLabel: row.stateLabel };
}

/** 某工具的远端算力池卡（状态口径与侧栏远端胶囊一致：remotePill）。 */
function remotePoolCard(
  agent: string,
  index: string,
  cli: readonly CliStatus[] | null,
  nodes: readonly NodeStatus[] | null,
  nodesError: AppError | null,
): CliCardModel {
  const pill = remotePill(agent, cli, nodes, nodesError);
  const pool = remoteNodesFor(nodes, agent);
  const probes = pool.flatMap((node) => (node.lastProbeAt === null ? [] : [node.lastProbeAt]));
  const kinds = [...new Set(pool.map((node) => transportKindLabel(node.runner)))];
  return {
    key: pill.id,
    kind: 'remote',
    index,
    name: pill.label,
    sub: `${agentLabel(agent)} · 远端算力池${kinds.length > 0 ? ` · 经 ${kinds.join(' / ')}` : ''}`,
    tone: pill.tone,
    stateLabel: pill.stateLabel,
    readingLabel: 'agents',
    reading: pool.length > 0 ? [...new Set(pool.flatMap((node) => node.agents))].join(' / ') : null,
    running: pool.length > 0 ? pill.running : null,
    lastProbeAt: probes.length > 0 ? Math.max(...probes) : null,
    note:
      pool.length > 1
        ? pool.map((node) => `${node.id}：${nodeStateWord(node)}`).join(' · ')
        : (pool[0]?.detail ?? null),
  };
}

/**
 * CLI 状态矩阵卡片（纯函数）：固定槽位 agy · codex ·（其他本机 CLI，锁定卡排在最后）· 远端传输通道 · 远端算力池（按工具）。
 * access = 逐工具的本机放置判定（组件内 useLocalPlacementResolver()）；缺省 = 策略未就绪（只看后端状态）。
 * runners = 别名快照中的传输配置（可缺省：仅按节点上报识别远端传输）。
 */
export function buildCliCards(
  cli: readonly CliStatus[] | null,
  nodes: readonly NodeStatus[] | null,
  errors: BoardErrors = {},
  access: LocalPlacementResolver | null = null,
  runners: readonly RunnerView[] | null = null,
): CliCardModel[] {
  const cliError = errors.cli ?? null;
  const nodesError = errors.nodes ?? null;
  const rows = buildLocalExecutorRows(cli, null, access, runners, nodes);
  const byId = new Map(rows.map((row) => [row.id, row] as const));

  const ids: string[] = [...LOCAL_PILL_EXECUTABLES];
  for (const row of rows) if (!ids.includes(row.id) && !row.locked) ids.push(row.id);
  for (const row of rows) if (!ids.includes(row.id)) ids.push(row.id);

  const cards: CliCardModel[] = ids.map((id, i) => {
    const index = `CLI-${pad2(i + 1)}`;
    const row = byId.get(id) ?? null;
    if (row?.locked) return lockedCard(row, index);
    return row ? localCard(row, index) : missingLocalCard(id, index, cli, cliError);
  });

  // 远端传输通道：配置中的非本机 runner 与节点上报的传输（只呈现中立的传输方式）
  const transports = describeRemoteTransports(cli, runners, nodes);
  transports.forEach((row, i) => {
    cards.push(transportCard(row, `RT-${pad2(i + 1)}`, cli, nodes, cliError));
  });

  // 远端算力池：远端节点上报的每个工具一张（M1-F05 · m3：尚无上报时不再以固定厂商名占位，不出现远端卡）
  remoteAgents(nodes).forEach((agent, i) => {
    cards.push(remotePoolCard(agent, `RT-${pad2(transports.length + i + 1)}`, cli, nodes, nodesError));
  });

  return cards;
}

/* ───────────────────────── 活跃 span 统计 ───────────────────────── */

export interface ActiveSpanStats {
  /** session_list 的 activeSpanCount 合计；null = 会话列表未就绪。 */
  sessionSpans: number | null;
  runningSessions: number | null;
  waitingSessions: number | null;
  /** 未锁定的本机 CLI 的 runningSpans 合计；null = cli_status 未就绪。 */
  localSpans: number | null;
  /** 远端节点（任意非本机传输）的 runningSpans 合计；null = node_status 未就绪。 */
  remoteSpans: number | null;
}

export function computeActiveSpanStats(
  sessions: readonly SessionSummary[] | null,
  cli: readonly CliStatus[] | null,
  nodes: readonly NodeStatus[] | null,
  access: LocalPlacementResolver | null = null,
  runners: readonly RunnerView[] | null = null,
): ActiveSpanStats {
  const localRows =
    cli === null
      ? null
      : buildLocalExecutorRows(cli, null, access, runners, nodes).filter((row) => !row.locked && row.status !== null);
  return {
    sessionSpans: sessions === null ? null : sumRunning(sessions.map((s) => s.activeSpanCount)),
    runningSessions: sessions === null ? null : sessions.filter((s) => s.status === 'running').length,
    waitingSessions: sessions === null ? null : sessions.filter((s) => s.status === 'waiting_user').length,
    localSpans: localRows === null ? null : sumRunning(localRows.map((row) => row.status?.runningSpans ?? 0)),
    remoteSpans: nodes === null ? null : sumRunning(nodes.filter(isRemoteNode).map((n) => n.runningSpans)),
  };
}

/* ───────────────────────── 节点状态矩阵 ───────────────────────── */

export interface NodeAgentChip {
  id: string;
  /** 本机节点上被安全策略的放置规则禁止的 agent。 */
  locked: boolean;
}

export interface NodeMatrixRow {
  id: string;
  display: string;
  detail: string | null;
  runner: RunnerKind;
  /** 中立的传输方式（本机 / SSH / 局域网 / 扩展通道）。 */
  runnerSub: string;
  enabled: boolean;
  onlineTone: 'ok' | 'err' | 'idle';
  onlineLabel: string;
  agents: NodeAgentChip[];
  running: number;
  lastProbeAt: number | null;
}

/** node_status → 节点矩阵行（纯函数）；access 缺省 = 策略未就绪（不标锁定，由后端裁决）。 */
export function buildNodeRows(nodes: readonly NodeStatus[], access: LocalPlacementResolver | null = null): NodeMatrixRow[] {
  return nodes.map((node) => {
    const online =
      node.online === true
        ? { onlineTone: 'ok' as const, onlineLabel: '在线' }
        : node.online === false
          ? { onlineTone: 'err' as const, onlineLabel: '离线' }
          : { onlineTone: 'idle' as const, onlineLabel: '未记录' };
    const local = !isRemoteNode(node);
    return {
      id: node.id,
      display: node.display,
      detail: node.detail,
      runner: node.runner,
      runnerSub: transportKindLabel(node.runner),
      enabled: node.enabled,
      ...online,
      agents: node.agents.map((id) => ({ id, locked: local && access !== null && access(id) === false })),
      running: Math.max(0, node.runningSpans),
      lastProbeAt: node.lastProbeAt,
    };
  });
}

/* ───────────────────────── 当前会话活跃 span ───────────────────────── */

export const SPAN_STATE_LABEL: Readonly<Record<SpanState, string>> = {
  queued: '排队',
  running: '在跑',
  waiting_user: '等你回答',
  done: '已跑完',
  failed: '失败',
  interrupted: '已中断',
};

/** CP §8.4 状态点映射：running → run pulse；waiting_user → warn；failed / interrupted → err；其余 → idle。 */
export function spanDotClass(state: SpanState): string {
  switch (state) {
    case 'running':
      return 'run pulse';
    case 'waiting_user':
      return 'warn';
    case 'failed':
    case 'interrupted':
      return 'err';
    default:
      return 'idle';
  }
}

export interface ActiveSpanRow {
  span: SpanView;
  /** 原始行数（快照与 transcript-tick 取大者）。 */
  lines: number;
  /** 本次运行期间收到的工具事件计数；没有运行期记录时为 null（渲染时结合 parserCaps 三态）。 */
  file: number | null;
  mcp: number | null;
  skill: number | null;
}

export function buildActiveSpanRows(
  turns: readonly TurnView[],
  live: Readonly<Record<string, SpanLive>>,
): ActiveSpanRow[] {
  const spans = turns.flatMap((turn) => turn.spans).filter((span) => isActiveSpanState(span.state));
  spans.sort((a, b) => b.queuedAt - a.queuedAt);
  return spans.map((span) => {
    const record = live[span.id];
    const count = (shape: 'file' | 'mcp' | 'skill'): number | null =>
      record ? record.toolEvents.filter((event) => event.shape === shape).length : null;
    return {
      span,
      lines: Math.max(0, span.transcriptLines, record ? record.tickLines : 0),
      file: count('file'),
      mcp: count('mcp'),
      skill: count('skill'),
    };
  });
}
