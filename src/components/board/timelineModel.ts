/**
 * WorkBoard M2 时间轴 / 表格派生模型（M2-FE-04 · m2-plan §3.4 · §2.4 / §2.5 board_snapshot）。
 *
 * 全部为纯函数：组件只负责渲染。坐标、文案与三态判定按快照一次算好（WorkBoard 以 useMemo 缓存），
 * 悬停 / 聚焦 / 切换都不重算（FA-06b）。
 *
 * - 时间域：每组一个 [from, end]，end = from + 宽度 × 25/24（右侧留 4% 给「现在」快照线，last 落在 96%）。
 *   百分比坐标供 HTML 泳道使用；SVG 阶梯图 / 派发箭线的横坐标用 0..1000 的 viewBox（= 百分比 × 10）。
 * - 并发阶梯：直接消费后端扫描线结果（ConcurrencySeries.points，已按「同一时刻先 −1 后 +1」合并首尾相接），
 *   前端**不重算并发**，只把阶梯点画成 H / V 折线与闭合面积；峰值标签与串行 / 并行段数作为文字摘要（FA-15）。
 * - 缺失值不补（C-18）：segment 缺 startedAt / endedAt 时标 unknown（虚线 + 最小宽度），派发 at = null 标「未记录」；
 *   计数 null 一律交给 `<Unrecorded>`，真实 0 照常显示 0。
 * - CLI「绑定任务」：BoardLane 不携带 executable，按角色默认执行器归属（controller / gemini → agy，codex → codex，
 *   claude → claude）。本机泳道归属该工具的本机卡；远端泳道（任意非本机 runner）归属该传输的通道卡与该工具的远端
 *   算力池卡（boardModel.transportCardKey / cliStatus.remotePillId）。本机锁定的工具卡不承载绑定（WorkBoard 不渲染）。
 */

import {
  isActiveSpanState,
  type BoardEvent,
  type BoardLane,
  type BoardLaneRole,
  type BoardLaneState,
  type ConcurrencySeries,
  type DispatchEdge,
  type DispatchKind,
  type LaneSegment,
  type ShapeType,
  type SpanState,
  type StepKind,
  type WorkGroup,
  type WorkGroupState,
} from '../../ipc/types';
import { decodeToolDetail } from '../../ipc/toolDetails';
import { SPAN_STATE_LABEL, transportCardKey } from './boardModel';
import { remotePillId } from '../../state/cliStatus';

/* ───────────────────────── 形状 / 角色 / 状态文案 ───────────────────────── */

/** 图例与表格的形状顺序（m2-plan §3.4）。 */
export const SHAPE_ORDER = ['file', 'mcp', 'skill', 'tool', 'approval', 'subtask'] as const satisfies readonly ShapeType[];

export interface ShapeMeta {
  label: string;
  /** 文本记号（表格列头、读屏摘要）；图形本身由 EventGlyph 内联 SVG 绘制。 */
  glyph: string;
}

export const SHAPE_META: Readonly<Record<ShapeType, ShapeMeta>> = {
  file: { label: '文件修改', glyph: '■' },
  mcp: { label: 'MCP 调用', glyph: '▲' },
  skill: { label: 'Skill 调用', glyph: '✦' },
  tool: { label: '其他工具', glyph: '●' },
  approval: { label: '决策卡', glyph: '◆' },
  subtask: { label: '子任务', glyph: '◇' },
};

export type RoleTone = 'ctrl' | 'claude' | 'gemini' | 'codex';

export const LANE_ROLE_META: Readonly<Record<BoardLaneRole, { label: string; icon: string; tone: RoleTone }>> = {
  dispatcher: { label: '中控 Dispatcher', icon: '00', tone: 'ctrl' },
  controller: { label: '中控', icon: '00', tone: 'ctrl' },
  // Q5 = A：泳道键与 tone 沿用遗留角色码，展示名为中立槽位名（与 chat/spanMeta · ROLE_LABEL 一致）
  claude: { label: '规划', icon: '01', tone: 'claude' },
  gemini: { label: '审查', icon: '02', tone: 'gemini' },
  codex: { label: '执行', icon: '03', tone: 'codex' },
};

export const LANE_STATE_LABEL: Readonly<Record<BoardLaneState, string>> = {
  run: '在跑',
  wait: '等你',
  done: '已跑完',
  queue: '排队',
  err: '失败',
  unknown: '未记录',
};

/** 泳道状态 → `.pill-badge` 语气。 */
export const LANE_STATE_BADGE: Readonly<Record<BoardLaneState, string>> = {
  run: 'run',
  wait: 'warn',
  done: 'ok',
  queue: '',
  err: 'err',
  unknown: '',
};

export const STEP_KIND_LABEL: Readonly<Record<StepKind, string>> = {
  triage_review: '分级复核',
  proposal: '独立提案',
  r1_review: 'R1 互审',
  synthesis: '综合',
  r2_review: 'R2 审阅',
  card_revision: '任务卡修订',
  execution: '沙箱执行',
  r3_review: 'R3 审查',
  summary: '中控汇报',
};

type Tone = 'run' | 'warn' | 'ok' | 'err' | '';

const GROUP_STATE: Readonly<Record<WorkGroupState, { label: string; tone: Tone }>> = {
  planning: { label: '规划中', tone: 'run' },
  assign_tasks: { label: '签发任务卡', tone: 'run' },
  execution: { label: '执行中', tone: 'run' },
  awaiting_decision: { label: '等你拍板', tone: 'warn' },
  reporting: { label: '汇报中', tone: 'run' },
  completed: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'err' },
  cancelled: { label: '已取消', tone: '' },
  queued: { label: '排队', tone: '' },
  running: { label: '在跑', tone: 'run' },
  waiting_user: { label: '等你回答', tone: 'warn' },
  done: { label: '已跑完', tone: 'ok' },
  interrupted: { label: '已中断', tone: 'err' },
};

export function groupStateMeta(state: WorkGroupState): { label: string; tone: Tone } {
  return GROUP_STATE[state] ?? { label: String(state), tone: '' };
}

export type SegmentClass = 'run' | 'wait' | 'done' | 'queue' | 'err';

/** span 状态 → 泳道 bar 的状态 class（m2-plan §3.4：run / wait / done / queue / err）。 */
export function segmentClass(state: SpanState): SegmentClass {
  switch (state) {
    case 'running':
      return 'run';
    case 'waiting_user':
      return 'wait';
    case 'queued':
      return 'queue';
    case 'done':
      return 'done';
    default:
      return 'err';
  }
}

/* ───────────────────────── 格式化 ───────────────────────── */

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 本地时间 hh:mm:ss（「截至」与时间轴刻度）。 */
export function formatClock(ts: number): string {
  if (!Number.isFinite(ts)) return '--:--:--';
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 耗时：< 1 s → `142 ms`；< 60 s → `6.2 s`；其余 → `2 m 05 s`。0 照常显示 `0 ms`。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)} m ${pad2(total % 60)} s`;
}

/** 千分位计数（token）。 */
export function formatCount(value: number): string {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 事件锚点的读屏名称：「文件修改 · src/x.rs · 6.2 s」（耗时缺失为「耗时未记录」，不写 0）。 */
export function eventAriaLabel(event: Pick<BoardEvent, 'shape' | 'title' | 'target' | 'durationMs'>): string {
  const meta = SHAPE_META[event.shape];
  const what = event.target ?? event.title;
  const duration = event.durationMs === null ? '耗时未记录' : formatDuration(event.durationMs);
  return `${meta?.label ?? event.shape} · ${what} · ${duration}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function clipDetail(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

function toolText(value: unknown, limit = 1024): string | null {
  return typeof value === 'string' && value !== '' ? clipDetail(value, limit) : null;
}

export function toolEventDetail(event: Pick<BoardEvent, 'shape' | 'title' | 'detail'>, live?: unknown) {
  const detail = { ...decodeToolDetail(event.detail), ...decodeToolDetail(live) };
  const mcp = /^mcp__([^_].*?)__(.+)$/.exec(event.title);
  const exitCode = typeof detail.exitCode === 'number' && Number.isInteger(detail.exitCode) ? detail.exitCode : null;
  const changes = Array.isArray(detail.changes)
    ? detail.changes.slice(0, 32).flatMap((entry: unknown) => {
      const change = asRecord(entry);
      return change ? [{ path: toolText(change.path), kind: toolText(change.kind, 64) }] : [];
    }) : null;
  return {
    note: event.detail && !event.detail.trimStart().startsWith('{') ? clipDetail(event.detail, 4096) : null,
    command: toolText(detail.command),
    exitCode,
    output: toolText(detail.output, 4096),
    changes,
    changesTruncated: detail.truncated === true || (Array.isArray(detail.changes) && detail.changes.length > 32),
    server: toolText(detail.server ?? mcp?.[1], 128),
    tool: toolText(detail.tool ?? mcp?.[2], 128),
  };
}

/* ───────────────────────── 时间域 ───────────────────────── */

export const MIN_DOMAIN_MS = 1000;

export interface TimeDomain {
  from: number;
  /** 组的最后时刻（终态组 = 最后活动；活跃组 = 快照时刻）。 */
  last: number;
  /** 绘图右端（last 落在 96%）。 */
  end: number;
}

export function timeDomain(from: number, to: number): TimeDomain {
  const start = Number.isFinite(from) ? from : 0;
  const last = Number.isFinite(to) ? Math.max(to, start) : start;
  const width = Math.max(last - start, MIN_DOMAIN_MS);
  return { from: start, last, end: start + (width * 25) / 24 };
}

/** 时刻 → 百分比（夹在 [0, 100]）。 */
export function toPct(domain: TimeDomain, t: number): number {
  const span = domain.end - domain.from;
  if (!(span > 0) || !Number.isFinite(t)) return 0;
  return Math.min(100, Math.max(0, ((t - domain.from) / span) * 100));
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function num(value: number): string {
  const rounded = round1(value);
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

/* ───────────────────────── 并发阶梯 ───────────────────────── */

/** 阶梯图 viewBox：宽 1000，高 64；基线 y = 56，满刻度 y = 14（上方留给峰值标签）。 */
export const CHART = { width: 1000, height: 64, base: 56, top: 14 } as const;

export interface StepChart {
  /** 阶梯折线（H / V 命令）。 */
  line: string;
  /** 闭合面积（折线 + 回到基线）。 */
  area: string;
  peak: number;
  /** 峰值首次出现的横坐标（viewBox 单位）；peak = 0 时为 null。 */
  peakX: number | null;
  peakLabel: string | null;
  serialRuns: number;
  parallelRuns: number;
  /** 文字摘要：「峰值并行 2；串行 3 段；并行 2 段」。 */
  summary: string;
  steps: ReadonlyArray<{ x: number; y: number; level: number }>;
}

/** 峰值标签（与 prototype 一致）：≥ 2 →「并行同时 N 个」；1 →「串行 1 个」；0 → 无。 */
export function peakLabel(peak: number): string | null {
  if (peak >= 2) return `并行同时 ${peak} 个`;
  if (peak === 1) return '串行 1 个';
  return null;
}

export function buildStepChart(series: ConcurrencySeries, domain: TimeDomain): StepChart {
  const points = series.points
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.level))
    .slice()
    .sort((a, b) => a.t - b.t);
  const peak = points.reduce((max, p) => Math.max(max, p.level), Math.max(0, series.peak));
  const scale = Math.max(2, peak);
  const yOf = (level: number): number => round1(CHART.base - (Math.max(0, level) / scale) * (CHART.base - CHART.top));
  const xOf = (t: number): number => round1(toPct(domain, t) * 10);

  const x0 = xOf(domain.from);
  let line = `M${num(x0)} ${num(yOf(0))}`;
  const steps: Array<{ x: number; y: number; level: number }> = [];
  for (const p of points) {
    const x = xOf(p.t);
    const y = yOf(p.level);
    line += `H${num(x)}V${num(y)}`;
    steps.push({ x, y, level: p.level });
  }
  line += `H${num(xOf(domain.last))}`;
  const area = `${line}V${num(CHART.base)}H${num(x0)}Z`;

  // 段数：只统计正长度区间；level 0 的空档打断「段」
  let serialRuns = 0;
  let parallelRuns = 0;
  let previous = 0;
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    const until = i + 1 < points.length ? points[i + 1].t : domain.last;
    if (!(until > p.t)) continue;
    const cls = p.level >= 2 ? 2 : p.level === 1 ? 1 : 0;
    if (cls !== previous) {
      if (cls === 1) serialRuns += 1;
      if (cls === 2) parallelRuns += 1;
      previous = cls;
    }
  }

  const peakPoint = peak > 0 ? points.find((p) => p.level === peak) : undefined;
  const parts =
    peak === 0
      ? ['暂无在跑记录（峰值 0）']
      : [`峰值${peak >= 2 ? '并行' : '串行'} ${peak}`, `串行 ${serialRuns} 段`, `并行 ${parallelRuns} 段`];
  if (series.excludedUnrecorded > 0) parts.push(`${series.excludedUnrecorded} 个 span 时刻未记录（未计入）`);

  return {
    line,
    area,
    peak,
    peakX: peakPoint ? xOf(peakPoint.t) : null,
    peakLabel: peakLabel(peak),
    serialRuns,
    parallelRuns,
    summary: parts.join('；'),
    steps,
  };
}

/** 调度形态胶囊：「并行扇出 + 串行接力（峰值同时 2 个）」。 */
export function patternLabel(group: Pick<WorkGroup, 'pattern' | 'concurrency' | 'dispatches'>): string {
  const peak = Math.max(0, group.concurrency.peak);
  const relay = group.dispatches.some((edge) => edge.kind === 'relay');
  switch (group.pattern) {
    case 'idle':
      return '空闲（暂无在跑 span）';
    case 'serial':
      return `${relay ? '串行接力' : '串行'}（峰值同时 ${peak} 个）`;
    case 'parallel':
      return `并行扇出（峰值同时 ${peak} 个）`;
    case 'mixed':
      return `并行扇出 + 串行接力（峰值同时 ${peak} 个）`;
    default:
      return `峰值同时 ${peak} 个`;
  }
}

/* ───────────────────────── 派发胶囊 ───────────────────────── */

/** 同一 from 在 1 秒内的 fanout 子边合并为一个胶囊（m2-plan §2.4.2）。 */
export const FANOUT_MERGE_MS = 1000;

export interface DispatchCapsule {
  key: string;
  /** 百分比横坐标。 */
  x: number;
  label: string;
  kind: DispatchKind;
  count: number;
  /** 派发时刻未记录（at = null）：位置取子 segment 起点，虚线标注。 */
  unrecorded: boolean;
}

function isStepKind(value: string): value is StepKind {
  return Object.hasOwn(STEP_KIND_LABEL, value);
}

/**
 * 派发标签：已带「派出 / 串行接力」前缀的原样保留；步骤种类与后端投影标题（`Verifying`）映射为中文；
 * 其余按 kind 加前缀。
 */
export function dispatchLabel(edge: Pick<DispatchEdge, 'label' | 'kind'>): string {
  const raw = edge.label.trim();
  const mapped = isStepKind(raw) ? STEP_KIND_LABEL[raw] : (projectedTitle(raw) ?? raw);
  if (/^(派出|串行接力)/.test(mapped)) return mapped;
  return `${edge.kind === 'relay' ? '串行接力' : '派出'} · ${mapped === '' ? '未命名步骤' : mapped}`;
}

export function buildDispatchCapsules(
  dispatches: readonly DispatchEdge[],
  domain: TimeDomain,
  childStart: (spanId: string) => number | null,
): DispatchCapsule[] {
  const out: DispatchCapsule[] = [];
  const open = new Map<string, { capsule: DispatchCapsule; at: number; base: string }>();
  dispatches.forEach((edge, index) => {
    const base = dispatchLabel(edge);
    if (edge.at === null) {
      const t = childStart(edge.toSpanId) ?? domain.from;
      out.push({ key: `u${index}:${edge.toSpanId}`, x: round1(toPct(domain, t)), label: base, kind: edge.kind, count: 1, unrecorded: true });
      return;
    }
    if (edge.kind === 'fanout') {
      const mergeKey = edge.fromSpanId ?? '';
      const previous = open.get(mergeKey);
      if (previous && Math.abs(edge.at - previous.at) <= FANOUT_MERGE_MS) {
        previous.capsule.count += 1;
        previous.capsule.label = `${previous.base} ×${previous.capsule.count}`;
        return;
      }
      const capsule: DispatchCapsule = { key: `f${index}:${edge.toSpanId}`, x: round1(toPct(domain, edge.at)), label: base, kind: 'fanout', count: 1, unrecorded: false };
      open.set(mergeKey, { capsule, at: edge.at, base });
      out.push(capsule);
      return;
    }
    out.push({ key: `${edge.kind[0]}${index}:${edge.toSpanId}`, x: round1(toPct(domain, edge.at)), label: base, kind: edge.kind, count: 1, unrecorded: false });
  });
  return out;
}

/* ───────────────────────── 泳道 ───────────────────────── */

/** 泳道行高（px）；board.css `.swim-row { height }` 与之一致，派发箭线 overlay 按行号计算纵坐标。 */
export const LANE_ROW_PX = 52;
/** bar 最小宽度（百分比），零时长 / 缺失端点的 segment 仍可见。 */
export const MIN_BAR_PCT = 0.6;

export interface SegmentView {
  spanId: string;
  state: SpanState;
  cls: SegmentClass;
  /** 缺 startedAt / endedAt（终态）→ 虚线最小宽度，不补时刻。 */
  unknown: boolean;
  left: number;
  width: number;
  right: number;
  caption: string;
  title: string;
}

export interface EventView {
  event: BoardEvent;
  x: number;
  label: string;
}

export interface LaneView {
  key: string;
  lane: BoardLane;
  row: number;
  label: string;
  sub: string;
  title: string;
  icon: string;
  tone: RoleTone;
  virtual: boolean;
  segments: SegmentView[];
  events: EventView[];
  /** 泳道 track 的读屏名称。 */
  summary: string;
}

export function laneLabel(role: BoardLaneRole): string {
  return LANE_ROLE_META[role]?.label ?? String(role);
}

/** 泳道副标题：「opus·xhigh @ <节点> · <传输>」（如 `remote-a · ssh`）；中控为虚拟泳道。 */
export function laneSub(lane: Pick<BoardLane, 'role' | 'alias' | 'effort' | 'node' | 'runner'>): string {
  if (lane.role === 'dispatcher') return '虚拟泳道 · 编排器（不计入并发）';
  const model = [lane.alias, lane.effort].filter((v): v is string => v !== null && v !== '').join('·');
  const where = [lane.node, lane.runner].filter((v): v is string => v !== null && v !== '').join(' · ');
  if (model && where) return `${model} @ ${where}`;
  return model || where || '未记录';
}

/**
 * 后端看板投影（telemetry/workboard.rs）为验证阶段合成的固定英文标题：任务卡处于验证中时，其锚点泳道 segment 的
 * caption 与编排器合成的 subtask 事件（id `verifying:<卡 id>`，target 为任务卡号）标题都写作 `Verifying`。
 * 前端统一换成自然中文；解析器事件的标题是真实工具名，不做替换。
 */
const PROJECTED_TITLE: Readonly<Record<string, string>> = { Verifying: '验证中' };

function projectedTitle(title: string): string | null {
  return Object.hasOwn(PROJECTED_TITLE, title) ? PROJECTED_TITLE[title] : null;
}

/** 编排器合成事件的显示形态：投影标题换成自然中文（target 等其余字段保持不变）。 */
export function localizeBoardEvent(event: BoardEvent): BoardEvent {
  if (event.origin !== 'orchestrator') return event;
  const title = projectedTitle(event.title.trim());
  return title === null ? event : { ...event, title };
}

function segmentCaption(seg: LaneSegment): string {
  const caption = seg.caption.trim();
  if (caption) return projectedTitle(caption) ?? caption;
  if (seg.stepKind) return STEP_KIND_LABEL[seg.stepKind] ?? seg.stepKind;
  return SPAN_STATE_LABEL[seg.state] ?? seg.state;
}

function segmentView(seg: LaneSegment, domain: TimeDomain, now: number): SegmentView {
  const active = isActiveSpanState(seg.state);
  let start: number | null = seg.startedAt ?? (seg.state === 'queued' ? (seg.dispatchedAt ?? seg.queuedAt) : null);
  let end: number | null = seg.endedAt ?? (active ? now : null);
  let unknown = false;
  if (start === null) {
    unknown = true;
    start = seg.dispatchedAt ?? seg.queuedAt;
  }
  if (end === null || end < start) {
    unknown = true;
    end = start;
  }
  const left = round1(toPct(domain, start));
  const right = round1(Math.max(toPct(domain, end), left));
  const width = round1(Math.max(MIN_BAR_PCT, right - left));
  const caption = segmentCaption(seg);
  const startText = seg.startedAt === null ? '开始未记录' : `开始 ${formatClock(seg.startedAt)}`;
  const endText = seg.endedAt === null ? (active ? '进行中' : '结束未记录') : `结束 ${formatClock(seg.endedAt)}`;
  return {
    spanId: seg.spanId,
    state: seg.state,
    cls: segmentClass(seg.state),
    unknown,
    left,
    width,
    right: round1(left + width),
    caption,
    title: `${caption} · ${SPAN_STATE_LABEL[seg.state] ?? seg.state} · ${startText} · ${endText}`,
  };
}

/** 中控（dispatcher）虚拟泳道排在最上方，其余保持后端顺序。 */
export function orderLanes(lanes: readonly BoardLane[]): BoardLane[] {
  return lanes
    .map((lane, index) => ({ lane, index }))
    .sort((a, b) => Number(b.lane.role === 'dispatcher') - Number(a.lane.role === 'dispatcher') || a.index - b.index)
    .map(({ lane }) => lane);
}

/* ───────────────────────── 派发箭线 ───────────────────────── */

export interface ArrowView {
  key: string;
  toSpanId: string;
  /** 折线（viewBox 0..1000 × 行像素）。 */
  d: string;
  /** 箭头三角形。 */
  head: string;
  kind: DispatchKind;
  /** at = null：虚线 +「未记录」标签。 */
  unrecorded: boolean;
  /** 标签位置：百分比横坐标 / 像素纵坐标。 */
  noteX: number;
  noteY: number;
}

function rowCenter(row: number): number {
  return row * LANE_ROW_PX + LANE_ROW_PX / 2;
}

/* ───────────────────────── 组视图 ───────────────────────── */

export interface GroupView {
  key: string;
  group: WorkGroup;
  domain: TimeDomain;
  chart: StepChart;
  capsules: DispatchCapsule[];
  lanes: LaneView[];
  arrows: ArrowView[];
  /** 「现在」快照线横坐标（viewBox 单位）；快照时刻不在本组时间域内时为 null。 */
  nowX: number | null;
  patternLabel: string;
  stateLabel: string;
  stateTone: Tone;
  ticks: string[];
  arrowSummary: string;
  lanesHeight: number;
  eventCount: number;
}

export function buildGroupView(group: WorkGroup, now: number): GroupView {
  const domain = timeDomain(group.from, group.to);
  const ordered = orderLanes(group.lanes);
  const segIndex = new Map<string, { row: number; seg: SegmentView; start: number }>();
  let eventCount = 0;

  const lanes: LaneView[] = ordered.map((lane, row) => {
    const meta = LANE_ROLE_META[lane.role] ?? { label: String(lane.role), icon: '··', tone: 'ctrl' as const };
    const segments = lane.segments.map((seg) => {
      const view = segmentView(seg, domain, now);
      segIndex.set(seg.spanId, { row, seg: view, start: seg.startedAt ?? seg.dispatchedAt ?? seg.queuedAt });
      return view;
    });
    const events = lane.events
      .map((event) => localizeBoardEvent(event))
      .sort((a, b) => a.occurredAt - b.occurredAt)
      .map((event) => ({ event, x: round1(toPct(domain, event.occurredAt)), label: eventAriaLabel(event) }));
    eventCount += events.length;
    const sub = laneSub(lane);
    const extra = lane.eventsTruncated > 0 ? `，另有 ${lane.eventsTruncated} 个事件未显示` : '';
    return {
      key: lane.key,
      lane,
      row,
      label: meta.label,
      sub,
      title: [sub, lane.cliModel].filter(Boolean).join(' · '),
      icon: meta.icon,
      tone: meta.tone,
      virtual: lane.role === 'dispatcher',
      segments,
      events,
      summary: `${meta.label} 泳道 · ${LANE_STATE_LABEL[lane.state] ?? lane.state} · ${events.length} 个事件${extra}`,
    };
  });

  const dispatcherRow = lanes.findIndex((lane) => lane.virtual);
  const counts: Record<DispatchKind, number> = { fanout: 0, relay: 0, single: 0 };
  let unrecorded = 0;
  const arrows: ArrowView[] = [];
  group.dispatches.forEach((edge, index) => {
    const child = segIndex.get(edge.toSpanId);
    if (!child) return;
    const x2 = round1(child.seg.left * 10);
    const y2 = rowCenter(child.row);
    const parent = edge.fromSpanId === null ? undefined : segIndex.get(edge.fromSpanId);
    let d: string;
    if (parent) {
      const x1 = round1(parent.seg.right * 10);
      const y1 = rowCenter(parent.row);
      const xm = x2 >= x1 ? x1 + (x2 - x1) / 2 : Math.max(0, x2 - 8);
      d = `M${num(x1)} ${num(y1)}H${num(xm)}V${num(y2)}H${num(x2)}`;
    } else {
      const x1 = Math.min(x2, round1(toPct(domain, edge.at ?? child.start) * 10));
      const y1 = dispatcherRow >= 0 ? rowCenter(dispatcherRow) : 0;
      d = `M${num(x1)} ${num(y1)}V${num(y2)}H${num(x2)}`;
    }
    counts[edge.kind] = (counts[edge.kind] ?? 0) + 1;
    if (edge.at === null) unrecorded += 1;
    arrows.push({
      key: `${index}:${edge.fromSpanId ?? 'ctrl'}>${edge.toSpanId}`,
      toSpanId: edge.toSpanId,
      d,
      head: `M${num(x2 - 7)} ${num(y2 - 4)}L${num(x2)} ${num(y2)}L${num(x2 - 7)} ${num(y2 + 4)}Z`,
      kind: edge.kind,
      unrecorded: edge.at === null,
      noteX: child.seg.left,
      noteY: y2,
    });
  });

  const capsules = buildDispatchCapsules(group.dispatches, domain, (spanId) => segIndex.get(spanId)?.start ?? null);
  const nowX = Number.isFinite(now) && now >= domain.from && now <= domain.end ? round1(toPct(domain, now) * 10) : null;
  const ticks = [0, 1, 2, 3, 4].map((i) => formatClock(domain.from + ((domain.end - domain.from) * i) / 4));
  const state = groupStateMeta(group.state);
  const arrowParts = [`扇出 ${counts.fanout}`, `接力 ${counts.relay}`, `单派 ${counts.single}`];
  if (unrecorded > 0) arrowParts.push(`派发时刻未记录 ${unrecorded}`);

  return {
    key: group.key,
    group,
    domain,
    chart: buildStepChart(group.concurrency, domain),
    capsules,
    lanes,
    arrows,
    nowX,
    patternLabel: patternLabel(group),
    stateLabel: state.label,
    stateTone: state.tone,
    ticks,
    arrowSummary: `派发箭线 ${arrows.length} 条：${arrowParts.join(' · ')}`,
    lanesHeight: lanes.length * LANE_ROW_PX,
    eventCount,
  };
}

/** 「只看等你」：只保留 waitingCount > 0 的组（后端已按 onlyWaiting 过滤，前端再兜底一次）。 */
export function visibleGroups(groups: readonly WorkGroup[], onlyWaiting: boolean): WorkGroup[] {
  return onlyWaiting ? groups.filter((group) => group.waitingCount > 0) : [...groups];
}

/* ───────────────────────── 表格视图 ───────────────────────── */

export interface TableRow {
  key: string;
  group: WorkGroup;
  lane: BoardLane;
  roleLabel: string;
  sub: string;
  stateLabel: string;
  stateBadge: string;
  patternText: string;
}

export function buildTableRows(groups: readonly WorkGroup[]): TableRow[] {
  return groups.flatMap((group) => {
    const patternText = patternLabel(group);
    return orderLanes(group.lanes).map((lane) => ({
      key: `${group.key}::${lane.key}`,
      group,
      lane,
      roleLabel: laneLabel(lane.role),
      sub: laneSub(lane),
      stateLabel: LANE_STATE_LABEL[lane.state] ?? lane.state,
      stateBadge: LANE_STATE_BADGE[lane.state] ?? '',
      patternText,
    }));
  });
}

/* ───────────────────────── CLI「绑定任务」 ───────────────────────── */

export interface CliBinding {
  sessionId: string;
  groupKey: string;
  runId: string | null;
  title: string;
  stage: string;
  state: SpanState;
}

/** 角色 → 默认执行器（BoardLane 不携带 executable）。 */
const ROLE_EXECUTABLE: Readonly<Record<Exclude<BoardLaneRole, 'dispatcher'>, string>> = {
  controller: 'agy',
  gemini: 'agy',
  codex: 'codex',
  claude: 'claude',
};

/**
 * 泳道 → CLI 卡片 key（与 boardModel.buildCliCards 的 key 一致）：本机泳道 → 该工具的本机卡；
 * 远端泳道 → 传输通道卡 + 该工具的远端算力池卡（不限定传输插件或节点 ID）。
 */
export function laneExecutorKeys(lane: Pick<BoardLane, 'role' | 'runner' | 'node'>): string[] {
  if (lane.role === 'dispatcher') return [];
  const executable = ROLE_EXECUTABLE[lane.role] ?? null;
  if (executable === null || lane.runner === null || lane.runner === '') return [];
  if (lane.runner === 'local') return [executable];
  return [transportCardKey(lane.runner), remotePillId(executable)];
}

const BIND_RANK: Readonly<Record<SpanState, number>> = {
  running: 3,
  waiting_user: 2,
  queued: 1,
  done: 0,
  failed: 0,
  interrupted: 0,
};

/** 每张 CLI 卡当前绑定的活跃 span（在跑优先，其次等你回答、排队）；快照未就绪时为 null。 */
export function buildCliBindings(groups: readonly WorkGroup[] | null): ReadonlyMap<string, CliBinding> | null {
  if (groups === null) return null;
  const out = new Map<string, CliBinding>();
  for (const group of groups) {
    for (const lane of group.lanes) {
      const keys = laneExecutorKeys(lane);
      if (keys.length === 0) continue;
      for (const seg of lane.segments) {
        if (!isActiveSpanState(seg.state)) continue;
        const binding: CliBinding = {
          sessionId: group.sessionId,
          groupKey: group.key,
          runId: group.runId,
          title: group.title,
          stage: segmentCaption(seg),
          state: seg.state,
        };
        for (const key of keys) {
          const previous = out.get(key);
          if (!previous || BIND_RANK[binding.state] > BIND_RANK[previous.state]) out.set(key, binding);
        }
      }
    }
  }
  return out;
}

/* ───────────────────────── 悬停详卡定位 ───────────────────────── */

export interface AnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export const HOVER_CARD_SIZE = { width: 312, height: 196 } as const;

/**
 * 悬停详卡定位：默认在锚点下方、水平居中；下方放不下时翻到上方；最终夹紧在视口内（留 pad 边距）。
 */
export function placeHoverCard(
  anchor: AnchorRect,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 10,
  pad = 12,
): { left: number; top: number; placement: 'below' | 'above' } {
  const width = Math.min(size.width, Math.max(0, viewport.width - pad * 2));
  const center = (anchor.left + anchor.right) / 2;
  const maxLeft = Math.max(pad, viewport.width - width - pad);
  const left = Math.min(maxLeft, Math.max(pad, center - width / 2));
  let top = anchor.bottom + gap;
  let placement: 'below' | 'above' = 'below';
  if (top + size.height > viewport.height - pad && anchor.top - gap - size.height >= pad) {
    top = anchor.top - gap - size.height;
    placement = 'above';
  }
  const maxTop = Math.max(pad, viewport.height - size.height - pad);
  top = Math.min(maxTop, Math.max(pad, top));
  return { left: Math.round(left), top: Math.round(top), placement };
}
