/**
 * Agent 轮（span）展示规则（FE-04 · 定稿 §8.3 / §9.3），纯函数，便于单测。
 *
 * - 头部：`角色 · 别名 · effort · 节点 · executable`；远端 span（runner ≠ local，runner 即远端传输 ID）把
 *   executable 写作中性的 `via <runner>`，如 `规划 · Opus · xhigh · <远端节点> · via <传输 ID>`。
 * - 远端判定与 orchMeta.needsRemoteCheck / RemoteStatusBar / DecisionCard 一致：只看 runner 是否为本机，
 *   不写死任何具体传输插件。
 * - 远端阶段按 span 实际节点显示，终态使用对应状态标签。
 * - 产物芯片：`@引用`（turn.refs）与工具事件中的文件目标（shape = file，或 target 形似项目内相对路径）。
 */

import {
  LIMITS,
  REMOTE_CANCELLABLE_STATES,
  isActiveSpanState,
  type Role,
  type SpanState,
  type SpanView,
} from '../../ipc/types';
import type { ToolEventView } from '../../state/chat';

/**
 * 角色展示名（Q5 = A）：内部 DB / IPC 仍沿用 4 个遗留角色码，界面一律显示中立槽位名
 * （与 workflowModel · LEGACY_SLOT 的 claude → planner / gemini → reviewer / codex → executor 同一映射），不写死厂商。
 */
export const ROLE_LABEL: Readonly<Record<Role, string>> = {
  controller: '中控',
  claude: '规划',
  gemini: '审查',
  codex: '执行',
};

/** 角色识别色 class（tokens：--r-ctrl / --r-claude / --r-gemini / --r-codex）。 */
export const ROLE_TONE: Readonly<Record<Role, string>> = {
  controller: 'ctrl',
  claude: 'claude',
  gemini: 'gemini',
  codex: 'codex',
};

export function roleLabel(role: string): string {
  return (ROLE_LABEL as Record<string, string>)[role] ?? role;
}

export function roleTone(role: string): string {
  return (ROLE_TONE as Record<string, string>)[role] ?? 'ctrl';
}

/** 别名展示名：首字母大写的短名（opus → Opus，opus-via-agy → Opus-via-agy）。 */
export function aliasLabel(alias: string): string {
  if (alias === '') return alias;
  return alias[0].toUpperCase() + alias.slice(1);
}

/** 远端 span：runner 是任意非本机的传输 ID（V1.2 · RunnerKind 为稳定的传输 ID 字符串）。 */
export function isRemoteSpan(span: Pick<SpanView, 'runner'>): boolean {
  return span.runner !== 'local' && span.runner !== '';
}

/** 头部的五段身份：角色 · 别名 · effort · 节点 · executable（远端为 `via <runner>`）。 */
export function spanIdentity(span: SpanView): string[] {
  return [
    roleLabel(span.role),
    aliasLabel(span.modelAlias),
    span.effort,
    span.execNode,
    isRemoteSpan(span) ? `via ${span.runner}` : span.executable,
  ];
}

export const STATE_LABEL: Readonly<Record<SpanState, string>> = {
  queued: '排队',
  running: '在跑',
  waiting_user: '等你回答',
  done: '已完成',
  failed: '失败',
  interrupted: '已中断',
};

export type BadgeTone = 'run' | 'ok' | 'warn' | 'err' | 'idle';

export function stateTone(state: SpanState): BadgeTone {
  switch (state) {
    case 'running':
      return 'run';
    case 'waiting_user':
      return 'warn';
    case 'done':
      return 'ok';
    case 'failed':
    case 'interrupted':
      return 'err';
    default:
      return 'idle';
  }
}

export function stateLabel(state: string): string {
  return (STATE_LABEL as Record<string, string>)[state] ?? state;
}

/** §9.3 远端阶段文案（只用于远端 span，见 isRemoteSpan）。 */
export function remotePhaseText(span: Pick<SpanView, 'state' | 'remoteJobId' | 'execNode'>): string {
  switch (span.state) {
    case 'queued':
      return '排队';
    case 'running':
      return span.remoteJobId ? `远端执行中 · ${span.execNode}` : `提交到 ${span.execNode}…`;
    case 'waiting_user':
      return `等你回答 · ${span.execNode}`;
    default:
      return stateLabel(span.state);
  }
}

/** 是否展示「取消远端任务」：remoteState = unknown（超时 / 重启后），或已终态但远端仍处于可取消状态。 */
export function canCancelRemote(span: SpanView): boolean {
  if (!isRemoteSpan(span) || span.remoteJobId === null || span.remoteState === null) return false;
  if (!REMOTE_CANCELLABLE_STATES.has(span.remoteState)) return false;
  if (span.remoteState === 'unknown') return true;
  // 本机已终态（超时 / 中断）而远端仍在 created / running：同样允许用户手动取消
  return !isActiveSpanState(span.state);
}

export interface ReplyLimitInfo {
  chars: number;
  max: number;
  /** ≥ 90% 视为接近上限。 */
  near: boolean;
}

/** 远端回复上限提示（P-02：task_report.message ≤ 8000 字符）。 */
export function remoteReplyLimit(text: string | null): ReplyLimitInfo {
  const chars = text === null ? 0 : Array.from(text).length;
  const max = LIMITS.remoteReplyMaxChars;
  return { chars, max, near: chars >= Math.floor(max * 0.9) };
}

/* ───────────────────────── 时间 ───────────────────────── */

/** 人类可读耗时：<1s → 640ms；<60s → 12.4s；<1h → 3m 05s；<24h → 2h 05m；更长 → 1d 3h。 */
export function formatDuration(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const totalSec = Math.floor(s);
  const m = Math.floor(totalSec / 60);
  if (m < 60) return `${m}m ${String(totalSec % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

/** span 耗时：终态 = endedAt - startedAt；进行中 = now - startedAt；未开始 = null。 */
export function spanElapsedMs(span: Pick<SpanView, 'startedAt' | 'endedAt'>, now: number): number | null {
  if (span.startedAt === null) return null;
  const end = span.endedAt ?? now;
  return Math.max(0, end - span.startedAt);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 轮次时间：同年显示「11-25 10:58」，跨年补年份（本地时区）。 */
export function formatTurnTime(ms: number, now: number = Date.now()): string {
  if (!Number.isFinite(ms)) return '未记录';
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  const date = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return sameYear ? `${date} ${time}` : `${d.getFullYear()}-${date} ${time}`;
}

export function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

/* ───────────────────────── 产物芯片 ───────────────────────── */

/** 规范化项目内相对路径；绝对路径、盘符、`..`、URL 或含空白时返回 null（不生成芯片）。 */
export function normalizeArtifactPath(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (value.startsWith('@')) value = value.slice(1);
  if (value === '' || value.length > 512) return null;
  if (/\s/.test(value) || /^[A-Za-z]:/.test(value) || /^[\\/]/.test(value) || /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    return null;
  }
  const parts = value
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.includes('..')) return null;
  return parts.join('/');
}

/** 形似文件路径（含扩展名或目录分隔符）——用于 shape ≠ file 的工具事件目标的保守识别。 */
function looksLikeFilePath(path: string): boolean {
  return /\.[A-Za-z0-9]{1,8}$/.test(path) || path.includes('/');
}

/** 工具事件中的文件目标：shape = file 直接采用；其余形状只在目标形似项目内文件时采用。 */
export function toolEventArtifacts(events: readonly ToolEventView[]): string[] {
  const out: string[] = [];
  for (const event of events) {
    const path = normalizeArtifactPath(event.target);
    if (path === null) continue;
    const accept = event.shape === 'file' || (event.shape === 'tool' && looksLikeFilePath(path));
    if (accept && !out.includes(path)) out.push(path);
  }
  return out;
}

export function uniquePaths(list: readonly (string | null | undefined)[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const path = normalizeArtifactPath(raw);
    if (path !== null && !out.includes(path)) out.push(path);
  }
  return out;
}

export function splitPath(path: string): { dir: string; base: string } {
  const index = path.lastIndexOf('/');
  return index === -1 ? { dir: '', base: path } : { dir: path.slice(0, index + 1), base: path.slice(index + 1) };
}

/** 工具事件的参数摘要（目标截断到 72 字符）。 */
export function toolTargetSummary(target: string | null): string {
  if (target === null || target.trim() === '') return '无参数';
  const chars = Array.from(target.replace(/\s+/g, ' ').trim());
  return chars.length > 72 ? `${chars.slice(0, 72).join('')}…` : chars.join('');
}
