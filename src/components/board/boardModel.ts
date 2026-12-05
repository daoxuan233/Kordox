/**
 * WorkBoard M1 子集的派生模型（FE-08 · CP §8.3 FE-08 · 定稿 §9.1 FE-08）：全部为纯函数，组件只负责渲染。
 *
 * - CLI 状态矩阵（buildCliCards）：cli_status 经 state/nodes 的 buildExecutorRows 统一判定（与 NodesModal 算力池同一口径），
 *   固定槽位 agy / codex 始终在位（数据未到时显示读取中 / 未记录，矩阵不跳动），其后是 cli_status 报告的其他本机 CLI；
 *   **U-01**：本机 claude（以及任何 localEnabled = false 的 CLI）只以「锁定卡」出现——不提供任何启用 / 探测入口，
 *   活跃 span 与最近探活记为「不适用」，也不计入本机活跃 span 合计；最后是远端通道 mac-bridge 与 Claude@mac-1。
 * - 节点状态矩阵（buildNodeRows）：node_status 逐行投影（启用态 / 在线 / 支持 Agent / 传输 runner / 活跃 span / 最近探活），
 *   online = null →「未记录」；本机 runner 节点上若出现 claude agent，按 U-01 标为锁定。
 * - 活跃 span 统计（computeActiveSpanStats）：会话侧来自 session_list（activeSpanCount / status），执行侧来自
 *   cli_status.runningSpans（仅未锁定的本机 CLI）与 node_status.runningSpans（mac-bridge 节点）。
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
  type SessionSummary,
  type SpanState,
  type SpanView,
  type TurnView,
} from '../../ipc/types';
import type { SpanLive } from '../../state/chat';
import { claudeRemoteNodes, summarizeCliPills } from '../../state/cliStatus';
import {
  U01_LOCKED_EXECUTABLES,
  buildExecutorRows,
  describeBridge,
  type ExecutorRow,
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

/** 不适用（U-01 锁定的本机 CLI 不计活跃 span、不探活）。 */
export const NOT_APPLICABLE = 'n/a' as const;
export type NotApplicable = typeof NOT_APPLICABLE;

export type CliCardKind = 'local' | 'locked' | 'bridge' | 'remote';

export interface CliCardModel {
  key: string;
  kind: CliCardKind;
  /** 卡片编号：本机 CLI-0n、远端通道 RT-0n。 */
  index: string;
  name: string;
  sub: string;
  tone: BoardTone;
  stateLabel: string;
  /** 读数行（版本 / node 版本 / agents）；null =「未记录」。 */
  readingLabel: string;
  reading: string | null;
  /** 活跃 span：数字 = 真实计数（含 0）；null =「未记录」；'n/a' = 不适用。 */
  running: number | null | NotApplicable;
  /** 最近探活：毫秒时间戳；null =「未记录」；'n/a' = 不适用（U-01：不探测）。 */
  lastProbeAt: number | null | NotApplicable;
  note: string | null;
}

export interface BoardErrors {
  cli?: AppError | null;
  nodes?: AppError | null;
}

/** 固定槽位：本机两项可执行 CLI（定稿 §9.1 FE-03 的胶囊顺序）。 */
const BASELINE_LOCAL: readonly string[] = ['agy', 'codex'];

const U01_NOTE = '本机不探测、不调用（包括 --version）；Claude 只经 mac-bridge 在 mac-1 / mac-2 远端运行。';

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function sumRunning(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + Math.max(0, Number.isFinite(value) ? value : 0), 0);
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

function lockedCard(id: string, row: ExecutorRow | null, index: string): CliCardModel {
  const reason = row?.lockReason ?? (U01_LOCKED_EXECUTABLES.includes(id) ? 'U-01' : null);
  const isU01 = reason === 'U-01' || U01_LOCKED_EXECUTABLES.includes(id);
  return {
    key: id,
    kind: 'locked',
    index,
    name: id,
    sub: row?.display ?? (id === 'claude' ? 'Claude Code CLI' : id),
    tone: 'lock',
    stateLabel: `已禁用${reason ? ` · ${reason}` : ''}`,
    readingLabel: '本机',
    reading: isU01 ? '不探测 · 不调用' : '本机禁用',
    running: NOT_APPLICABLE,
    lastProbeAt: NOT_APPLICABLE,
    note: isU01 ? U01_NOTE : `本机禁用（${reason ?? 'localEnabled = false'}），不提供启用入口。`,
  };
}

/**
 * CLI 状态矩阵卡片（纯函数）：agy · codex ·（其他本机 CLI）· claude（U-01 锁定）· mac-bridge · Claude@mac-1。
 */
export function buildCliCards(
  cli: readonly CliStatus[] | null,
  nodes: readonly NodeStatus[] | null,
  errors: BoardErrors = {},
  /** V1.1：安全策略是否允许本机运行仅支持 Anthropic 的工具（缺省 / null = 未就绪，按不允许处理）。 */
  allowLocalAnthropic: boolean | null = false,
): CliCardModel[] {
  const cliError = errors.cli ?? null;
  const allowed = allowLocalAnthropic === true;
  const rows = buildExecutorRows(cli, null, allowLocalAnthropic);
  const byId = new Map(rows.map((row) => [row.id, row] as const));

  const ids: string[] = [...BASELINE_LOCAL];
  for (const row of rows) {
    if (!ids.includes(row.id) && !U01_LOCKED_EXECUTABLES.includes(row.id)) ids.push(row.id);
  }
  for (const id of U01_LOCKED_EXECUTABLES) if (!ids.includes(id)) ids.push(id);

  const cards: CliCardModel[] = ids.map((id, i) => {
    const index = `CLI-${pad2(i + 1)}`;
    const row = byId.get(id) ?? null;
    if ((U01_LOCKED_EXECUTABLES.includes(id) && !allowed) || row?.locked) return lockedCard(id, row, index);
    return row ? localCard(row, index) : missingLocalCard(id, index, cli, cliError);
  });

  // 远端通道 1：mac-bridge 传输（node + bridge.mjs）
  const bridge = describeBridge(cli, null, nodes);
  const bridgeBase = {
    key: 'mac-bridge',
    kind: 'bridge' as const,
    index: 'RT-01',
    name: 'mac-bridge',
    sub: 'sync-console 传输 · node + bridge.mjs',
    readingLabel: 'node',
    reading: bridge.nodeVersion,
    running: bridge.status ? Math.max(0, bridge.status.runningSpans) : null,
    lastProbeAt: bridge.lastProbeAt,
    note: nodes === null ? null : `远端节点 ${bridge.remoteOnline}/${bridge.remoteEnabled} 在线`,
  };
  if (bridge.status === null && cliError) {
    cards.push({ ...bridgeBase, tone: 'warn', stateLabel: '状态未知', note: `cli_status 读取失败（${cliError.code}）` });
  } else if (bridge.status === null && cli === null) {
    cards.push({ ...bridgeBase, tone: 'idle', stateLabel: '读取中…' });
  } else {
    cards.push({ ...bridgeBase, tone: bridge.tone, stateLabel: bridge.stateLabel });
  }

  // 远端通道 2：Claude 双 Mac 池（状态口径与侧栏胶囊一致）
  const pill = summarizeCliPills(cli, nodes, { cli: cliError, nodes: errors.nodes ?? null })[2];
  const pool = claudeRemoteNodes(nodes);
  const lastProbeAt = Math.max(...pool.flatMap((node) => node.lastProbeAt === null ? [] : [node.lastProbeAt]));
  cards.push({
    key: pill.id,
    kind: 'remote',
    index: 'RT-02',
    name: pill.label,
    sub: 'Claude 角色 · via mac-bridge',
    tone: pill.tone,
    stateLabel: pill.stateLabel,
    readingLabel: 'agents',
    reading: pool.length > 0 ? [...new Set(pool.flatMap((node) => node.agents))].join(' / ') : null,
    running: pool.length > 0 ? pill.running : null,
    lastProbeAt: Number.isFinite(lastProbeAt) ? lastProbeAt : null,
    note: pool.length > 1
      ? pool.map((node) => `${node.id}：${!node.enabled ? '未启用' : node.online === true ? '在线' : node.online === false ? '离线' : '未记录'}`).join(' · ')
      : pool[0]?.detail ?? null,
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
  /** runner = mac-bridge 的节点 runningSpans 合计；null = node_status 未就绪。 */
  remoteSpans: number | null;
}

export function computeActiveSpanStats(
  sessions: readonly SessionSummary[] | null,
  cli: readonly CliStatus[] | null,
  nodes: readonly NodeStatus[] | null,
  allowLocalAnthropic: boolean | null = false,
): ActiveSpanStats {
  const localRows =
    cli === null ? null : buildExecutorRows(cli, null, allowLocalAnthropic).filter((row) => !row.locked && row.status !== null);
  return {
    sessionSpans: sessions === null ? null : sumRunning(sessions.map((s) => s.activeSpanCount)),
    runningSessions: sessions === null ? null : sessions.filter((s) => s.status === 'running').length,
    waitingSessions: sessions === null ? null : sessions.filter((s) => s.status === 'waiting_user').length,
    localSpans: localRows === null ? null : sumRunning(localRows.map((row) => row.status?.runningSpans ?? 0)),
    remoteSpans:
      nodes === null ? null : sumRunning(nodes.filter((n) => n.runner === 'mac-bridge').map((n) => n.runningSpans)),
  };
}

/* ───────────────────────── 节点状态矩阵 ───────────────────────── */

export interface NodeAgentChip {
  id: string;
  /** 本机 runner 节点上的 U-01 锁定 agent（claude）。 */
  locked: boolean;
}

export interface NodeMatrixRow {
  id: string;
  display: string;
  detail: string | null;
  runner: RunnerKind;
  runnerSub: string;
  enabled: boolean;
  onlineTone: 'ok' | 'err' | 'idle';
  onlineLabel: string;
  agents: NodeAgentChip[];
  running: number;
  lastProbeAt: number | null;
}

const RUNNER_SUB: Readonly<Record<RunnerKind, string>> = {
  local: 'LocalCliRunner',
  'mac-bridge': 'sync-console',
};

export function buildNodeRows(nodes: readonly NodeStatus[], allowLocalAnthropic: boolean | null = false): NodeMatrixRow[] {
  const allowed = allowLocalAnthropic === true;
  return nodes.map((node) => {
    const online =
      node.online === true
        ? { onlineTone: 'ok' as const, onlineLabel: '在线' }
        : node.online === false
          ? { onlineTone: 'err' as const, onlineLabel: '离线' }
          : { onlineTone: 'idle' as const, onlineLabel: '未记录' };
    return {
      id: node.id,
      display: node.display,
      detail: node.detail,
      runner: node.runner,
      runnerSub: RUNNER_SUB[node.runner] ?? node.runner,
      enabled: node.enabled,
      ...online,
      agents: node.agents.map((id) => ({
        id,
        locked: node.runner === 'local' && U01_LOCKED_EXECUTABLES.includes(id) && !allowed,
      })),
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
