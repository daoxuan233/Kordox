/**
 * 侧栏会话树的纯函数模型（FE-03 · CP §8.3 / §8.4）。不依赖 React 与 store，便于单测与 FA-06 性能基准。
 *
 * - buildTree：project_list + session_list → 按项目分组的可见树。
 *   · 关键字（不区分大小写）同时匹配项目名与会话标题：项目名命中 → 保留该项目下全部会话（仍受「仅在跑 / 待处理」
 *     约束）；只有会话命中 → 只保留命中的会话；都不命中 → 整组隐藏。
 *   · 「仅在跑 / 待处理」= 在跑（running / activeSpanCount > 0）、等你回答（waiting_user）、失败、已中断。
 *   · 筛选生效期间分组一律按「筛选展开态」显示（缺省全部展开，用户在筛选中折叠的分组记在 filterOverrides，
 *     不写库）；无筛选时按 project.uiCollapsed，并允许临时展开覆盖（例如 URL 恢复选中会话时展开所在项目）。
 * - visibleKeys：把可见树按渲染顺序展平成 treeitem 键序列，供 ARIA tree 的 ↑/↓/Home/End 与 roving tabindex 使用。
 * - sessionStatusMeta：会话状态 → 状态点（running → run pulse；waiting_user → warn；failed / interrupted → err；
 *   done → ok；idle → idle）与中文标签。
 * - formatRelativeTime：会话行右侧的相对时间（刚刚 / N 分钟前 / N 小时前 / 昨天 / N 天前 / MM-DD / YYYY-MM-DD）。
 */

import type { Project, SessionStatus, SessionSummary } from '../ipc/types';

/** 乐观插入的「创建中」会话 ID 前缀（session_create 返回前的占位行）。 */
export const PENDING_SESSION_PREFIX = 'pending-session-';

export function isPendingSessionId(id: string): boolean {
  return id.startsWith(PENDING_SESSION_PREFIX);
}

/* ───────────────────────── 会话状态 ───────────────────────── */

export type StatusTone = 'run' | 'warn' | 'err' | 'ok' | 'idle';

export interface SessionStatusMeta {
  tone: StatusTone;
  /** 状态点的 class（`.dot` 之外的修饰类）。 */
  dotClass: string;
  label: string;
}

const STATUS_META: Readonly<Record<SessionStatus, SessionStatusMeta>> = {
  running: { tone: 'run', dotClass: 'run pulse', label: '在跑' },
  waiting_user: { tone: 'warn', dotClass: 'warn breathe', label: '等你回答' },
  failed: { tone: 'err', dotClass: 'err', label: '失败' },
  interrupted: { tone: 'err', dotClass: 'err ring', label: '已中断' },
  done: { tone: 'ok', dotClass: 'ok', label: '已完成' },
  idle: { tone: 'idle', dotClass: 'idle', label: '未开始' },
};

const PENDING_META: SessionStatusMeta = { tone: 'idle', dotClass: 'idle pulse-soft', label: '创建中…' };

/** 会话的有效状态：有活跃 span 但摘要仍是 idle / done 等终态时，按「在跑」显示（以活跃数为准）。 */
export function effectiveStatus(session: Pick<SessionSummary, 'status' | 'activeSpanCount'>): SessionStatus {
  if (session.activeSpanCount > 0 && session.status !== 'waiting_user' && session.status !== 'running') {
    return 'running';
  }
  return session.status;
}

export function sessionStatusMeta(session: Pick<SessionSummary, 'id' | 'status' | 'activeSpanCount'>): SessionStatusMeta {
  if (isPendingSessionId(session.id)) return PENDING_META;
  return STATUS_META[effectiveStatus(session)] ?? STATUS_META.idle;
}

/** 「仅在跑 / 待处理」：在跑、等你回答、失败、已中断（CP §8.4 中映射到 run / warn / err 的状态）。 */
export function isAttentionSession(session: Pick<SessionSummary, 'id' | 'status' | 'activeSpanCount'>): boolean {
  if (isPendingSessionId(session.id)) return false;
  const status = effectiveStatus(session);
  return status === 'running' || status === 'waiting_user' || status === 'failed' || status === 'interrupted';
}

/* ───────────────────────── 相对时间 ───────────────────────── */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function startOfDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** 会话行的相对时间（按本地时区计算「昨天」）；未来时间（时钟漂移）一律视为「刚刚」。 */
export function formatRelativeTime(ms: number, now: number = Date.now()): string {
  if (!Number.isFinite(ms)) return '未记录';
  const diff = now - ms;
  if (diff < MINUTE) return '刚刚';
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} 分钟前`;
  const dayGap = Math.round((startOfDay(now) - startOfDay(ms)) / DAY);
  if (diff < DAY && dayGap === 0) return `${Math.floor(diff / HOUR)} 小时前`;
  if (dayGap <= 1) return diff < DAY ? `${Math.floor(diff / HOUR)} 小时前` : '昨天';
  if (dayGap < 7) return `${dayGap} 天前`;
  const date = new Date(ms);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  const md = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  return sameYear ? md : `${date.getFullYear()}-${md}`;
}

/** 悬停提示用的绝对时间（本地时区，24 小时制）。 */
export function formatAbsoluteTime(ms: number): string {
  if (!Number.isFinite(ms)) return '未记录';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/* ───────────────────────── 树模型 ───────────────────────── */

export type TreeKey = `p:${string}` | `s:${string}`;

export function projectKey(projectId: string): TreeKey {
  return `p:${projectId}`;
}

export function sessionKey(sessionId: string): TreeKey {
  return `s:${sessionId}`;
}

export function parseTreeKey(key: string): { kind: 'project' | 'session'; id: string } | null {
  if (key.startsWith('p:')) return { kind: 'project', id: key.slice(2) };
  if (key.startsWith('s:')) return { kind: 'session', id: key.slice(2) };
  return null;
}

export interface TreeGroup {
  project: Project;
  /** 可见会话（已按筛选裁剪，按 updatedAt 倒序；创建中的占位行置顶）。 */
  sessions: SessionSummary[];
  expanded: boolean;
  /** 项目名命中关键字。 */
  nameMatch: boolean;
  /** 该项目下（筛选前）全部会话数。 */
  totalSessions: number;
  /** 该项目下（筛选前）需要关注的会话：有失败 / 中断 → err，否则有等你回答 → warn。 */
  attention: 'warn' | 'err' | null;
  /** 该项目下（筛选前）在跑的会话数。 */
  running: number;
}

export interface TreeInput {
  projects: readonly Project[];
  sessions: readonly SessionSummary[];
  query?: string;
  onlyActive?: boolean;
  /** 无筛选时的临时展开覆盖（projectId → 是否展开），不写库。 */
  expandOverrides?: Readonly<Record<string, boolean>>;
  /** 筛选生效期间用户折叠 / 展开的分组（projectId → 是否展开），筛选条件变化时清空。 */
  filterOverrides?: Readonly<Record<string, boolean>>;
}

export interface TreeModel {
  groups: TreeGroup[];
  /** 关键字非空或「仅在跑 / 待处理」打开。 */
  filterActive: boolean;
  query: string;
  onlyActive: boolean;
  /** 全部项目中需要关注（在跑 / 待处理）的会话数（「仅在跑 / 待处理」开关的计数提示）。 */
  attentionCount: number;
  /** 全部会话数（不含创建中的占位行）。 */
  totalSessions: number;
  /** 当前可见的会话数。 */
  visibleSessions: number;
}

export function normalizeQuery(query: string | undefined): string {
  return (query ?? '').trim().toLowerCase();
}

function byRecency(a: SessionSummary, b: SessionSummary): number {
  const pa = isPendingSessionId(a.id) ? 1 : 0;
  const pb = isPendingSessionId(b.id) ? 1 : 0;
  if (pa !== pb) return pb - pa;
  return b.updatedAt - a.updatedAt;
}

export function buildTree(input: TreeInput): TreeModel {
  const query = normalizeQuery(input.query);
  const onlyActive = input.onlyActive === true;
  const filterActive = query !== '' || onlyActive;
  const expandOverrides = input.expandOverrides ?? {};
  const filterOverrides = input.filterOverrides ?? {};

  const byProject = new Map<string, SessionSummary[]>();
  let attentionCount = 0;
  let totalSessions = 0;
  for (const session of input.sessions) {
    const list = byProject.get(session.projectId);
    if (list) list.push(session);
    else byProject.set(session.projectId, [session]);
    if (!isPendingSessionId(session.id)) {
      totalSessions += 1;
      if (isAttentionSession(session)) attentionCount += 1;
    }
  }

  const groups: TreeGroup[] = [];
  let visibleSessions = 0;
  for (const project of input.projects) {
    const all = [...(byProject.get(project.id) ?? [])].sort(byRecency);
    const nameMatch = query !== '' && project.name.toLowerCase().includes(query);
    let visible = onlyActive ? all.filter((s) => isPendingSessionId(s.id) || isAttentionSession(s)) : all;
    if (query !== '' && !nameMatch) {
      visible = visible.filter((s) => s.title.toLowerCase().includes(query));
    }
    if (filterActive && visible.length === 0 && !nameMatch) continue;

    let attention: TreeGroup['attention'] = null;
    let running = 0;
    for (const s of all) {
      if (isPendingSessionId(s.id)) continue;
      const status = effectiveStatus(s);
      if (status === 'running') running += 1;
      if (status === 'failed' || status === 'interrupted') attention = 'err';
      else if (status === 'waiting_user' && attention === null) attention = 'warn';
    }

    const expanded = filterActive
      ? (filterOverrides[project.id] ?? true)
      : (expandOverrides[project.id] ?? !project.uiCollapsed);
    visibleSessions += visible.length;
    groups.push({
      project,
      sessions: visible,
      expanded,
      nameMatch,
      totalSessions: all.filter((s) => !isPendingSessionId(s.id)).length,
      attention,
      running,
    });
  }

  return {
    groups,
    filterActive,
    query,
    onlyActive,
    attentionCount,
    totalSessions,
    visibleSessions,
  };
}

/** 渲染顺序的可见 treeitem 键序列（折叠分组的会话不计入）。 */
export function visibleKeys(model: Pick<TreeModel, 'groups'>): TreeKey[] {
  const keys: TreeKey[] = [];
  for (const group of model.groups) {
    keys.push(projectKey(group.project.id));
    if (!group.expanded) continue;
    for (const session of group.sessions) keys.push(sessionKey(session.id));
  }
  return keys;
}

/** 会话所在分组的键（← 回到父节点）。 */
export function parentKeyOf(model: Pick<TreeModel, 'groups'>, key: TreeKey): TreeKey | null {
  const parsed = parseTreeKey(key);
  if (!parsed || parsed.kind !== 'session') return null;
  for (const group of model.groups) {
    if (group.sessions.some((s) => s.id === parsed.id)) return projectKey(group.project.id);
  }
  return null;
}

/** 在可见键序列中移动：delta = ±1；越界时停在首尾（APG tree 不循环）。 */
export function moveKey(keys: readonly TreeKey[], current: TreeKey | null, delta: 1 | -1): TreeKey | null {
  if (keys.length === 0) return null;
  const index = current === null ? -1 : keys.indexOf(current);
  if (index === -1) return delta > 0 ? keys[0] : keys[keys.length - 1];
  const next = Math.min(keys.length - 1, Math.max(0, index + delta));
  return keys[next];
}
