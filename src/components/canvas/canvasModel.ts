/**
 * TopologyCanvas 纯函数模型（M2-FE-05 · m2-plan §3.5 · prototype「视图 3：可视化编排画布」）。
 *
 * - 设计坐标 990 × 676（与 SVG viewBox 同值）：6 个参数舱模块卡的 rect、4 向物理端口圆心、7 条贝塞尔连线
 *   （edge-invoke / r1 / assign / r2 / codex / r3 / notify）的端点与控制点全部由这里计算，组件只负责渲染。
 * - 数据只来自 OrchestrationRunView（steps / route / review / taskCards / decisions）、别名快照与 Settings；
 *   缺失一律显示「未记录」。回放帧只由 steps 的真实时间戳（startedAt / endedAt / createdAt）派生：
 *   不新增步骤、不插值时刻，时刻缺失的终态排在时间线末尾并标「时刻未记录」。
 * - 语气映射由画布自建（不 import ../board/**，WorkBoard 与 TopologyCanvas 两个懒加载 chunk 互不耦合）；
 *   状态点不带 `.pulse`：画布静止优先，空闲时 DOM 中不存在任何会触发 CSS 动画的类名。
 * - 本文件无 IO、无颜色字面量（FA-01）。
 */

import {
  isTerminalOrchestrationState,
  type AliasSnapshot,
  type DecisionView,
  type Effort,
  type OrchestrationRunView,
  type OrchestrationState,
  type ReviewConfig,
  type Role,
  type RolePin,
  type RouteMode,
  type RoutePins,
  type RunnerKind,
  type StepKind,
  type StepState,
  type StepView,
} from '../../ipc/types';
import { remotePillId, type CliPillId, type CliPillTone } from '../../state/cliStatus';
import { transportKindLabel } from '../../state/nodes';
// M1-F05（M0·F07 R1 m5）：风险标记规则只从轻量独立模块引用（零运行时依赖），不经编排卡片规则模块
import { RISK_PASS_LABEL, riskFlagsOf } from '../chat/riskFlags';

/* ───────────────────────── 语气（画布自建的纯状态样式映射） ───────────────────────── */

export type CanvasTone = 'ok' | 'run' | 'warn' | 'err' | 'idle' | 'sig';

/** 状态点 class（layout.css `.dot`）：刻意不含 `.pulse`，画布空闲时不运行任何动画。 */
const DOT_CLASS: Readonly<Record<CanvasTone, string>> = {
  ok: 'ok',
  run: 'run',
  warn: 'warn',
  err: 'err',
  idle: 'idle',
  sig: 'ctrl',
};

/** 状态胶囊 class（layout.css `.pill-badge`）。 */
const BADGE_CLASS: Readonly<Record<CanvasTone, string>> = {
  ok: 'ok',
  run: 'run',
  warn: 'warn',
  err: 'err',
  idle: '',
  sig: 'sig',
};

export function dotClass(tone: CanvasTone): string {
  return `dot ${DOT_CLASS[tone]}`;
}

export function badgeClass(tone: CanvasTone): string {
  const extra = BADGE_CLASS[tone];
  return extra === '' ? 'pill-badge' : `pill-badge ${extra}`;
}

/** 侧栏 CLI 胶囊语气（cliStatus）→ 画布语气（同名子集）。 */
export function toneOfPill(tone: CliPillTone): CanvasTone {
  return tone;
}

/** 角色展示名（Q5 = A）：遗留角色码只作内部键，界面显示中立槽位名（与 chat/spanMeta · ROLE_LABEL 一致）。 */
export const ROLE_LABEL: Readonly<Record<Role, string>> = {
  controller: '中控',
  claude: '规划',
  gemini: '审查',
  codex: '执行',
};

/** 角色识别色点（canvas.css `.dot.claude / .gemini / .codex`，中控沿用 layout.css `.dot.ctrl`）。 */
export const ROLE_DOT: Readonly<Record<Role, string>> = {
  controller: 'ctrl',
  claude: 'claude',
  gemini: 'gemini',
  codex: 'codex',
};

/* ───────────────────────── 设计坐标与模块卡 ───────────────────────── */

export const DESIGN_W = 990;
export const DESIGN_H = 676;
export const VIEWBOX = `0 0 ${DESIGN_W} ${DESIGN_H}`;

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type CanvasNodeId = 'controller' | 'claude' | 'gemini' | 'assign' | 'codex' | 'guard';
export type PortSide = 'top' | 'right' | 'bottom' | 'left';
export const PORT_SIDES: readonly PortSide[] = ['top', 'right', 'bottom', 'left'];

export interface CanvasNodeSpec {
  id: CanvasNodeId;
  /** 角色节点（可点击打开节点配置抽屉）；BRIDGE / GUARD 为 null。 */
  role: Role | null;
  modId: string;
  title: string;
  desc: string;
  /** 无 run 时的就绪概览取自哪个侧栏 CLI 胶囊。 */
  pill: CliPillId | null;
  rect: Rect;
}

/**
 * V1.1 M0：modId 是模块卡抬头栏上对用户可见的「角色 · 职责」标签（不再显示 MOD-00 / DISPATCHER 等内部代号）；
 * 内部 id 与 `data-node` 等测试定位属性保持不变。
 */
export const NODE_SPECS: Readonly<Record<CanvasNodeId, CanvasNodeSpec>> = {
  controller: {
    id: 'controller',
    role: 'controller',
    modId: '中控 · 调度与汇报',
    title: '中控',
    desc: '唯一面向你的汇报出口：评估难度、分派任务并精炼汇报',
    pill: 'agy',
    rect: { x: 252, y: 8, w: 486, h: 132 },
  },
  claude: {
    id: 'claude',
    role: 'claude',
    modId: '主控 · 架构与综合',
    title: '规划',
    desc: '综合两份方案 · 签发任务卡 · 审查交付结果',
    // 远端算力池胶囊（`<工具>@remote`，按工具汇总任意非本机传输的节点，不绑定具体传输或节点 ID）
    pill: remotePillId('claude'),
    rect: { x: 60, y: 220, w: 344, h: 164 },
  },
  gemini: {
    id: 'gemini',
    role: 'gemini',
    modId: '协同 · 独立互审',
    title: '审查',
    desc: '独立提出方案（关闭审查也会保留）· 互审方案 · 审阅任务卡',
    pill: 'agy',
    rect: { x: 588, y: 220, w: 344, h: 164 },
  },
  assign: {
    id: 'assign',
    role: null,
    modId: '派发 · 任务流转',
    title: '任务派发',
    desc: '规划席位签发带写入范围的任务卡，经审阅后派发给执行席位',
    pill: null,
    rect: { x: 60, y: 426, w: 344, h: 72 },
  },
  codex: {
    id: 'codex',
    role: 'codex',
    modId: '执行 · 沙箱实现',
    title: '执行',
    desc: '在隔离的沙箱副本中实现，不直接改动你的项目',
    pill: 'codex',
    rect: { x: 60, y: 530, w: 344, h: 132 },
  },
  guard: {
    id: 'guard',
    role: null,
    modId: '护栏 · 交付审查',
    title: '交付审查护栏',
    desc: '最多审查 1–2 轮；超过上限会暂停并等你决定是否追加一轮。',
    pill: null,
    rect: { x: 588, y: 530, w: 344, h: 132 },
  },
};

export const CANVAS_NODE_ORDER: readonly CanvasNodeId[] = ['controller', 'claude', 'gemini', 'assign', 'codex', 'guard'];

/** 参数舱预览 / 节点抽屉中的角色模块（顺序 = MOD 编号）。 */
export const ROLE_NODE_ORDER: readonly Role[] = ['controller', 'claude', 'gemini', 'codex'];

export interface ZoneSpec {
  id: 'session' | 'planning';
  label: string;
  rect: Rect;
  /** 区域标签左上角（跨在区域框上沿）。 */
  tag: Point;
}

export const DAG_ZONES: readonly ZoneSpec[] = [
  {
    id: 'session',
    label: 'SESSION DOMAIN · 单会话完整编排域',
    rect: { x: 16, y: 158, w: 958, h: 506 },
    tag: { x: 34, y: 147 },
  },
  {
    id: 'planning',
    label: 'PLANNING PHASE · 双模型独立提案与综合区',
    rect: { x: 40, y: 196, w: 910, h: 204 },
    tag: { x: 58, y: 185 },
  },
];

export function portPoint(node: CanvasNodeId, side: PortSide): Point {
  const r = NODE_SPECS[node].rect;
  switch (side) {
    case 'top':
      return { x: r.x + r.w / 2, y: r.y };
    case 'right':
      return { x: r.x + r.w, y: r.y + r.h / 2 };
    case 'bottom':
      return { x: r.x + r.w / 2, y: r.y + r.h };
    case 'left':
      return { x: r.x, y: r.y + r.h / 2 };
  }
}

/* ───────────────────────── 贝塞尔连线 ───────────────────────── */

export type EdgeId = 'invoke' | 'r1' | 'assign' | 'r2' | 'codex' | 'r3' | 'notify';
export type ReviewGateKey = 'r1' | 'r2' | 'r3';

export interface PortRef {
  node: CanvasNodeId;
  side: PortSide;
}

export interface EdgeSpec {
  id: EdgeId;
  from: PortRef;
  to: PortRef;
  /** 该边受哪个 D4 门禁控制。 */
  gate: ReviewGateKey | null;
  dashed: boolean;
  /** R1 为双向互审，不画箭头。 */
  arrow: boolean;
  label: string;
}

export const EDGE_SPECS: readonly EdgeSpec[] = [
  {
    id: 'invoke',
    from: { node: 'controller', side: 'bottom' },
    to: { node: 'claude', side: 'top' },
    gate: null,
    dashed: false,
    arrow: true,
    label: '中控派发 · 规划提案',
  },
  {
    id: 'r1',
    from: { node: 'claude', side: 'right' },
    to: { node: 'gemini', side: 'left' },
    gate: 'r1',
    dashed: false,
    arrow: false,
    label: 'R1 方案互审 · 审查独立提案',
  },
  {
    id: 'assign',
    from: { node: 'claude', side: 'bottom' },
    to: { node: 'assign', side: 'top' },
    gate: null,
    dashed: false,
    arrow: true,
    label: '综合并签发任务卡',
  },
  {
    id: 'r2',
    from: { node: 'gemini', side: 'bottom' },
    to: { node: 'assign', side: 'right' },
    gate: 'r2',
    dashed: true,
    arrow: true,
    label: 'R2 任务卡审阅',
  },
  {
    id: 'codex',
    from: { node: 'assign', side: 'bottom' },
    to: { node: 'codex', side: 'top' },
    gate: null,
    dashed: false,
    arrow: true,
    label: '派发沙箱执行',
  },
  {
    id: 'r3',
    from: { node: 'codex', side: 'right' },
    to: { node: 'guard', side: 'left' },
    gate: 'r3',
    dashed: true,
    arrow: true,
    label: 'R3 交付审查',
  },
  {
    id: 'notify',
    from: { node: 'claude', side: 'left' },
    to: { node: 'controller', side: 'left' },
    gate: null,
    dashed: true,
    arrow: true,
    label: '回报中控 · 单出口汇报',
  },
];

export const EDGE_IDS: readonly EdgeId[] = EDGE_SPECS.map((spec) => spec.id);

export interface Bezier {
  p0: Point;
  c1: Point;
  c2: Point;
  p3: Point;
}

const NORMALS: Readonly<Record<PortSide, Point>> = {
  top: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
};

/** 控制点不越出画板（留 6 设计单位边距）。 */
const BOARD_MARGIN = 6;

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** 端口圆心出发，沿端口法线方向伸出控制点（伸出长度随距离缩放，夹在 18–150）。 */
export function edgeBezier(from: PortRef, to: PortRef): Bezier {
  const p0 = portPoint(from.node, from.side);
  const p3 = portPoint(to.node, to.side);
  const reach = clamp(Math.hypot(p3.x - p0.x, p3.y - p0.y) * 0.45, 18, 150);
  const control = (point: Point, side: PortSide): Point => ({
    x: clamp(point.x + NORMALS[side].x * reach, BOARD_MARGIN, DESIGN_W - BOARD_MARGIN),
    y: clamp(point.y + NORMALS[side].y * reach, BOARD_MARGIN, DESIGN_H - BOARD_MARGIN),
  });
  return { p0, c1: control(p0, from.side), c2: control(p3, to.side), p3 };
}

export function bezierPath(b: Bezier): string {
  const pt = (p: Point): string => `${round1(p.x)} ${round1(p.y)}`;
  return `M ${pt(b.p0)} C ${pt(b.c1)}, ${pt(b.c2)}, ${pt(b.p3)}`;
}

export function bezierPoint(b: Bezier, t: number): Point {
  const u = 1 - t;
  const w0 = u * u * u;
  const w1 = 3 * u * u * t;
  const w2 = 3 * u * t * t;
  const w3 = t * t * t;
  return {
    x: round1(w0 * b.p0.x + w1 * b.c1.x + w2 * b.c2.x + w3 * b.p3.x),
    y: round1(w0 * b.p0.y + w1 * b.c1.y + w2 * b.c2.y + w3 * b.p3.y),
  };
}

/** 被连线占用的端口（`node:side`），渲染时加强描边。 */
export const LINKED_PORTS: ReadonlySet<string> = new Set(
  EDGE_SPECS.flatMap((spec) => [`${spec.from.node}:${spec.from.side}`, `${spec.to.node}:${spec.to.side}`]),
);

/* ───────────────────────── 步骤 → 节点 / 连线 ───────────────────────── */

/** 步骤沿哪条边流动（triage_review 是中控内部复核，不对应任何边）。 */
export function edgeOfStep(step: Pick<StepView, 'kind' | 'role'>): EdgeId | null {
  switch (step.kind) {
    case 'proposal':
      // D4 铁律：审查席位（gemini）的独立提案沿 R1 边交给规划席位综合（关总闸也照常派发）
      return step.role === 'gemini' ? 'r1' : 'invoke';
    case 'r1_review':
      return 'r1';
    case 'synthesis':
    case 'card_revision':
      return 'assign';
    case 'r2_review':
      return 'r2';
    case 'execution':
      return 'codex';
    case 'r3_review':
      return 'r3';
    case 'summary':
      return 'notify';
    default:
      return null;
  }
}

/** 步骤属于哪些模块卡：角色节点按 role；BRIDGE = assign_tasks 阶段；GUARD = r3_review。 */
export function stepBelongsTo(node: CanvasNodeId, step: Pick<StepView, 'role' | 'phase' | 'kind'>): boolean {
  if (node === 'assign') return step.phase === 'assign_tasks';
  if (node === 'guard') return step.kind === 'r3_review';
  return step.role === node;
}

export const STEP_KIND_LABEL: Readonly<Record<StepKind, string>> = {
  triage_review: '分级复核',
  proposal: '独立提案',
  r1_review: 'R1 互审',
  synthesis: '方案综合',
  r2_review: 'R2 审阅',
  card_revision: '任务卡修订',
  execution: '沙箱执行',
  r3_review: 'R3 审查',
  summary: '中控汇报',
};

export const STEP_STATE_LABEL: Readonly<Record<StepState, string>> = {
  pending: '待派发',
  running: '在跑',
  done: '已完成',
  failed: '失败',
  skipped: '已短路',
  cancelled: '已取消',
};

export const STEP_STATE_TONE: Readonly<Record<StepState, CanvasTone>> = {
  pending: 'idle',
  running: 'run',
  done: 'ok',
  failed: 'err',
  skipped: 'idle',
  cancelled: 'warn',
};

function isReviewKind(kind: StepKind): boolean {
  return kind === 'r1_review' || kind === 'r2_review' || kind === 'r3_review';
}

/** 「R1 互审 第 2 轮 · 已完成」「沙箱执行 第 2 次 · 在跑」。 */
export function stepText(step: Pick<StepView, 'kind' | 'state' | 'round' | 'attempt'>): string {
  let suffix = '';
  if (isReviewKind(step.kind) && step.round > 0) suffix = ` 第 ${step.round} 轮`;
  else if (step.kind === 'execution' && step.attempt > 1) suffix = ` 第 ${step.attempt} 次`;
  return `${STEP_KIND_LABEL[step.kind]}${suffix} · ${STEP_STATE_LABEL[step.state]}`;
}

export function sortSteps(steps: readonly StepView[]): StepView[] {
  return [...steps].sort((a, b) => a.seq - b.seq);
}

export interface NodeRuntime {
  steps: StepView[];
  /** 运行中的最近一步优先，否则 seq 最大的一步。 */
  latest: StepView | null;
  running: boolean;
}

export function nodeRuntime(node: CanvasNodeId, steps: readonly StepView[]): NodeRuntime {
  const own = sortSteps(steps.filter((step) => stepBelongsTo(node, step)));
  const running = own.filter((step) => step.state === 'running');
  const latest = running.length > 0 ? running[running.length - 1] : (own[own.length - 1] ?? null);
  return { steps: own, latest, running: running.length > 0 };
}

/* ───────────────────────── D4 门禁 ───────────────────────── */

/** §1.4：effective(Rk) = master ∧ rk。 */
export function gateEffective(review: ReviewConfig, gate: ReviewGateKey): boolean {
  return review.master && review[gate];
}

/**
 * 画布原地门禁的点击补丁（与 prototype syncReview 的「总闸关闭时先打开总闸」一致）：
 *   - 总闸开：切换该门；
 *   - 总闸关：先打开总闸，并启用该门（开关从「关」变为「开」，符合 role=switch 的语义）。
 */
export function gateTogglePatch(review: ReviewConfig, gate: ReviewGateKey): Partial<ReviewConfig> {
  switch (gate) {
    case 'r1':
      return review.master ? { r1: !review.r1 } : { master: true, r1: true };
    case 'r2':
      return review.master ? { r2: !review.r2 } : { master: true, r2: true };
    case 'r3':
      return review.master ? { r3: !review.r3 } : { master: true, r3: true };
  }
}

export function gatePillText(gate: 'r1' | 'r2', on: boolean): string {
  if (gate === 'r1') return on ? 'R1 规划互审 · 开' : 'R1 互审 · 关（保留独立提案）';
  return on ? 'R2 任务卡审阅 · 开' : 'R2 任务卡审阅 · 短路';
}

export function r3SwitchText(on: boolean, limit: number): string {
  return on ? `R3 交付审查：开启（硬上限 ${limit} 轮）` : 'R3 交付审查：已短路（点击开启）';
}

/** 「R1 开 · R2 关 · R3 2 轮」（总闸关闭时三项一律为关）。 */
export function reviewSummary(review: ReviewConfig): string {
  if (!review.master) return '总闸关（保留审查独立提案）';
  const r3 = review.r3 ? `R3 ${review.r3Limit} 轮` : 'R3 关';
  return `R1 ${review.r1 ? '开' : '关'} · R2 ${review.r2 ? '开' : '关'} · ${r3}`;
}

export function sameEffectiveReview(a: ReviewConfig, b: ReviewConfig): boolean {
  const gates: readonly ReviewGateKey[] = ['r1', 'r2', 'r3'];
  if (gates.some((gate) => gateEffective(a, gate) !== gateEffective(b, gate))) return false;
  return !gateEffective(a, 'r3') || a.r3Limit === b.r3Limit;
}

/* ───────────────────────── 连线状态 ───────────────────────── */

export interface EdgeView {
  id: EdgeId;
  d: string;
  mid: Point;
  dashed: boolean;
  arrow: boolean;
  gate: ReviewGateKey | null;
  label: string;
  /** 门禁短路（按所展示 run 的启动快照，或步骤以 skipped 落库）。 */
  gateOff: boolean;
  running: boolean;
  done: boolean;
  /** 只有实时跟随（非回放静态帧）且有在跑步骤时才播放流光。 */
  flowing: boolean;
}

export function buildEdgeViews(steps: readonly StepView[], review: ReviewConfig, live: boolean): EdgeView[] {
  return EDGE_SPECS.map((spec) => {
    const bezier = edgeBezier(spec.from, spec.to);
    const own = steps.filter((step) => edgeOfStep(step) === spec.id);
    const running = own.some((step) => step.state === 'running');
    const skipped = own.length > 0 && own.every((step) => step.state === 'skipped');
    const gateOff = spec.gate !== null && (!gateEffective(review, spec.gate) || skipped);
    return {
      id: spec.id,
      d: bezierPath(bezier),
      mid: bezierPoint(bezier, 0.5),
      dashed: spec.dashed,
      arrow: spec.arrow,
      gate: spec.gate,
      label: spec.label,
      gateOff,
      running,
      done: !running && own.some((step) => step.state === 'done'),
      flowing: live && running,
    };
  });
}

export function edgeClassName(edge: EdgeView): string {
  const classes = ['edge-path', `edge-${edge.id}`];
  if (edge.dashed) classes.push('dashed');
  if (edge.gateOff) classes.push(edge.gate === 'r1' ? 'muted proposal-only' : 'muted');
  if (edge.done) classes.push('is-done');
  if (edge.running) classes.push('is-active');
  if (edge.flowing) classes.push('active-flow');
  return classes.join(' ');
}

/* ───────────────────────── 参数舱 ───────────────────────── */

export type BayMode = 'auto' | 'pin' | 'default';

export const BAY_MODE_LABEL: Readonly<Record<BayMode, string>> = {
  auto: 'Auto 托管',
  pin: '手动锁定',
  default: '角色默认',
};

export interface RoleBay {
  role: Role;
  /** ready = 有值；loading = 别名快照读取中；unrecorded = 没有可用数据（显示「未记录」）。 */
  status: 'ready' | 'loading' | 'unrecorded';
  source: 'run' | 'defaults';
  alias: string | null;
  /** 「alias · display」（悬停提示）。 */
  aliasTitle: string | null;
  effort: Effort | null;
  node: string | null;
  runner: RunnerKind | null;
  mode: BayMode | null;
  /** 「<节点展示名> · SSH」「<节点展示名> · 原生 CLI」（传输只呈现中立的方式标签）。 */
  location: string | null;
  /** RouteEntryView.adjustment：自动回落 / 告警原因（非空时必须显示）。 */
  adjustment: string | null;
}

/**
 * 参数舱 Runner 读数：本机 = LocalCliRunner；其余 runner 均为外部传输 ID（V1.2 · bindings/RunnerKind），只显示
 * 中立的传输方式（state/nodes · transportKindLabel：SSH / 局域网 / 扩展通道），不写死任何传输插件或设备名。
 */
export function runnerLabel(runner: RunnerKind | null): string {
  if (!runner) return '未记录';
  if (runner === 'local') return 'LocalCliRunner';
  return `远端 · ${transportKindLabel(runner)}`;
}

/** 「<节点展示名> · 原生 CLI」（本机）/「<节点展示名> · SSH」（远端：中立的传输方式标签）；runner 缺失时只显示节点。 */
export function locationText(snapshot: AliasSnapshot | null, node: string, runner: RunnerKind | null): string {
  const display = snapshot?.nodes.find((item) => item.id === node)?.display ?? node;
  if (!runner) return display;
  if (runner === 'local') return `${display} · 原生 CLI`;
  return `${display} · ${transportKindLabel(runner)}`;
}

function aliasTitleOf(snapshot: AliasSnapshot | null, alias: string): string {
  const view = snapshot?.aliases.find((item) => item.id === alias);
  return view ? `${alias} · ${view.display}` : alias;
}

function emptyBay(role: Role, source: RoleBay['source'], status: RoleBay['status']): RoleBay {
  return {
    role,
    status,
    source,
    alias: null,
    aliasTitle: null,
    effort: null,
    node: null,
    runner: null,
    mode: null,
    location: null,
    adjustment: null,
  };
}

/** 有 run：参数舱严格等于 run.route 中该角色的条目。 */
export function bayFromRun(run: Pick<OrchestrationRunView, 'route' | 'mode'>, role: Role, snapshot: AliasSnapshot | null): RoleBay {
  const entry = run.route.find((item) => item.role === role);
  if (!entry) return emptyBay(role, 'run', 'unrecorded');
  const mode: BayMode = entry.source === 'pin' ? 'pin' : run.mode === 'auto' ? 'auto' : 'default';
  const adjustment = typeof entry.adjustment === 'string' && entry.adjustment.trim() !== '' ? entry.adjustment.trim() : null;
  return {
    role,
    status: 'ready',
    source: 'run',
    alias: entry.alias,
    aliasTitle: aliasTitleOf(snapshot, entry.alias),
    effort: entry.effort,
    node: entry.node,
    runner: entry.runner,
    mode,
    location: locationText(snapshot, entry.node, entry.runner),
    adjustment,
  };
}

export function isPinned(pin: RolePin | null | undefined): boolean {
  return pin != null && (pin.alias != null || pin.effort != null || pin.node != null);
}

export function hasAnyPin(pins: RoutePins | null | undefined): boolean {
  if (pins == null) return false;
  return ROLE_NODE_ORDER.some((role) => isPinned(pins[role]));
}

/** 无 run：aliases.roles.*.default 叠加 routePins（被 pin 的字段总是取 pin，§1.7）。 */
export function bayFromDefaults(
  snapshot: AliasSnapshot | null,
  loading: boolean,
  role: Role,
  routeMode: RouteMode,
  pins: RoutePins,
): RoleBay {
  const view = snapshot?.roles.find((item) => item.id === role) ?? null;
  if (snapshot === null || view === null) return emptyBay(role, 'defaults', loading ? 'loading' : 'unrecorded');
  const pin = pins[role];
  const alias = pin?.alias ?? view.default.alias;
  const effort = pin?.effort ?? view.default.effort;
  const node = pin?.node ?? view.default.node;
  const runner = snapshot.nodes.find((item) => item.id === node)?.runner ?? null;
  const mode: BayMode = isPinned(pin) ? 'pin' : routeMode === 'auto' ? 'auto' : 'default';
  return {
    role,
    status: 'ready',
    source: 'defaults',
    alias,
    aliasTitle: aliasTitleOf(snapshot, alias),
    effort,
    node,
    runner,
    mode,
    location: locationText(snapshot, node, runner),
    adjustment: null,
  };
}

/* ───────────────────────── run 选择与运行态 ───────────────────────── */

export interface CanvasRuns {
  /** 当前会话最近一个未终态的 run。 */
  current: OrchestrationRunView | null;
  /** 当前会话最近一个 run（任意状态）。 */
  latest: OrchestrationRunView | null;
}

export function pickCanvasRuns(runs: Readonly<Record<string, OrchestrationRunView>>, sessionId: string | null): CanvasRuns {
  let current: OrchestrationRunView | null = null;
  let latest: OrchestrationRunView | null = null;
  if (sessionId === null) return { current, latest };
  for (const run of Object.values(runs)) {
    if (run.sessionId !== sessionId) continue;
    if (latest === null || run.createdAt > latest.createdAt) latest = run;
    if (!isTerminalOrchestrationState(run.state) && (current === null || run.createdAt > current.createdAt)) current = run;
  }
  return { current, latest };
}

export function pendingDecision(run: Pick<OrchestrationRunView, 'decisions'> | null): DecisionView | null {
  return run?.decisions.find((decision) => decision.state === 'pending') ?? null;
}

export const RUN_STATE_LABEL: Readonly<Record<OrchestrationState, string>> = {
  planning: 'Planning 规划',
  assign_tasks: '签发任务卡',
  execution: '沙箱执行',
  awaiting_decision: '等你拍板',
  reporting: '中控汇报',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

export const RUN_STATE_TONE: Readonly<Record<OrchestrationState, CanvasTone>> = {
  planning: 'run',
  assign_tasks: 'run',
  execution: 'run',
  awaiting_decision: 'warn',
  reporting: 'run',
  completed: 'ok',
  failed: 'err',
  cancelled: 'idle',
};

export interface R3Progress {
  on: boolean;
  round: number;
  limit: number;
}

/** GUARD「k / limit 轮」：k = 已开始的 R3 最大轮次；limit = 启动快照 r3Limit + 已授权的追加轮次。 */
export function r3Progress(
  run: Pick<OrchestrationRunView, 'review' | 'taskCards'>,
  steps: readonly StepView[],
): R3Progress {
  const round = steps
    .filter((step) => step.kind === 'r3_review' && step.state !== 'skipped' && step.state !== 'pending')
    .reduce((max, step) => Math.max(max, step.round), 0);
  const extra = run.taskCards.reduce((max, card) => Math.max(max, card.r3ExtraRounds), 0);
  return { on: gateEffective(run.review, 'r3'), round, limit: run.review.r3Limit + extra };
}

/**
 * 派发模块的任务卡摘要结构（只读 run.taskCards，不推断）：摘要文案 + 「带风险通过」放行状态
 * （M0-F03 · F03 R1 m7：`TaskCardView.riskFlags` 非空即带风险通过，规整口径与 chat/orchMeta.riskFlagsOf 一致）。
 */
export interface TaskCardDigest {
  /** 「3 张任务卡 · 已派发 2 · R2 退回 1 · 带风险通过 1」。 */
  text: string;
  /** riskFlags 非空（带风险通过）的任务卡数。 */
  riskCards: number;
  /** 全部任务卡的风险标记：逐卡规整后合并去重，保持卡片与后端顺序；空 = 没有带风险通过的任务卡。 */
  riskFlags: string[];
}

export function taskCardDigest(run: Pick<OrchestrationRunView, 'taskCards'>): TaskCardDigest {
  const cards = run.taskCards;
  if (cards.length === 0) return { text: '尚未签发任务卡', riskCards: 0, riskFlags: [] };
  const riskFlags: string[] = [];
  let riskCards = 0;
  for (const card of cards) {
    const flags = riskFlagsOf(card);
    if (flags.length === 0) continue;
    riskCards += 1;
    for (const flag of flags) if (!riskFlags.includes(flag)) riskFlags.push(flag);
  }
  const dispatched = cards.filter((card) => card.stage === 'dispatched').length;
  const returned = cards.filter((card) => card.r2Result === 'returned').length;
  const skipped = cards.filter((card) => card.r2Result === 'skipped').length;
  const parts = [`${cards.length} 张任务卡`, `已派发 ${dispatched}`];
  if (returned > 0) parts.push(`R2 退回 ${returned}`);
  if (skipped > 0) parts.push(`R2 短路 ${skipped}`);
  if (riskCards > 0) parts.push(`${RISK_PASS_LABEL} ${riskCards}`);
  return { text: parts.join(' · '), riskCards, riskFlags };
}

/** 派发模块的任务卡摘要文案（= taskCardDigest(run).text）。 */
export function taskCardSummary(run: Pick<OrchestrationRunView, 'taskCards'>): string {
  return taskCardDigest(run).text;
}

/* ───────────────────────── 回放（只按 DB 步骤的真实时间重演） ───────────────────────── */

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function formatClock(at: number | null): string {
  if (at === null || !Number.isFinite(at)) return '时刻未记录';
  const date = new Date(at);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

const REPLAY_EVENT_WORD: Readonly<Record<StepState, string>> = {
  pending: '待派发',
  running: '开始',
  done: '完成',
  failed: '失败',
  skipped: '短路',
  cancelled: '取消',
};

export interface ReplayFrame {
  index: number;
  /** 该帧对应的 DB 时刻（null = 终态时刻未记录，排在最后）。 */
  at: number | null;
  stepId: string;
  state: StepState;
  /** 截至该帧已出现的步骤（来自 run.steps 的同一批记录，只按时刻改写 state）。 */
  steps: StepView[];
  label: string;
}

interface ReplayEvent {
  at: number | null;
  step: StepView;
  state: StepState;
  /** 同一步骤内：开始先于结束。 */
  phase: number;
  /** 同一时刻不同步骤：先结束后开始（串行接力首尾相接）。 */
  order: number;
}

function compareAt(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

/**
 * 回放帧：每个 DB 时刻事件一帧。
 *   - startedAt → 该步进入 running；endedAt → 该步的终态（即 DB 中的 state）；
 *   - skipped → 在 endedAt（缺失时 createdAt）短路；从未开始也没有结束时刻 → 在 createdAt 呈现 DB 状态；
 *   - 已开始、未记录结束时刻、但 DB 状态已不是 running → 终态事件排到末尾（时刻未记录）。
 * 最后一帧的步骤集合与状态与 run.steps 完全一致；任何一帧都不含 run.steps 之外的步骤。
 */
export function buildReplayFrames(run: Pick<OrchestrationRunView, 'steps'>): ReplayFrame[] {
  const events: ReplayEvent[] = [];
  for (const step of run.steps) {
    if (step.state === 'skipped') {
      events.push({ at: step.endedAt ?? step.createdAt, step, state: 'skipped', phase: 0, order: 1 });
      continue;
    }
    const started = step.startedAt !== null;
    const ended = step.endedAt !== null;
    if (started) events.push({ at: step.startedAt, step, state: 'running', phase: 0, order: 1 });
    if (ended) events.push({ at: step.endedAt, step, state: step.state, phase: 1, order: 0 });
    else if (started && step.state !== 'running') events.push({ at: null, step, state: step.state, phase: 1, order: 0 });
    if (!started && !ended) events.push({ at: step.createdAt, step, state: step.state, phase: 0, order: 1 });
  }
  events.sort(
    (a, b) =>
      compareAt(a.at, b.at) ||
      (a.step.id === b.step.id ? a.phase - b.phase : a.order - b.order || a.step.seq - b.step.seq),
  );

  const ordered = sortSteps(run.steps);
  const current = new Map<string, StepState>();
  return events.map((event, index) => {
    current.set(event.step.id, event.state);
    const steps = ordered
      .filter((step) => current.has(step.id))
      .map((step) => {
        const state = current.get(step.id);
        return state === undefined || state === step.state ? step : { ...step, state };
      });
    return {
      index,
      at: event.at,
      stepId: event.step.id,
      state: event.state,
      steps,
      label: `${formatClock(event.at)} · ${ROLE_LABEL[event.step.role]} ${STEP_KIND_LABEL[event.step.kind]} ${REPLAY_EVENT_WORD[event.state]}`,
    };
  });
}

/* ───────────────────────── 视口（等比缩放 + 平移） ───────────────────────── */

/** 画布宽度低于该值（或视口 < 1100px）时，canvas.css 把画板切换为纵向堆叠。 */
export const STACK_BREAKPOINT = 820;
export const FIT_MIN = 0.55;
export const FIT_MAX = 1.25;
export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 2;
export const ZOOM_STEP = 1.2;

export interface ViewportState {
  x: number;
  y: number;
  zoom: number;
}

export function fitScale(width: number): number {
  if (!(width > 0)) return 1;
  return clamp(width / DESIGN_W, FIT_MIN, FIT_MAX);
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return clamp(zoom, ZOOM_MIN, ZOOM_MAX);
}

export interface BoardTransform {
  scale: number;
  tx: number;
  ty: number;
  /** 视口高度（= 设计高度 × 适配缩放）。 */
  height: number;
}

/** 适配缩放 × 用户缩放；缩放后的画板在视口内居中，再叠加平移。 */
export function boardTransform(width: number, viewport: ViewportState): BoardTransform {
  const fit = fitScale(width);
  const scale = fit * clampZoom(viewport.zoom);
  const viewW = width > 0 ? width : DESIGN_W * fit;
  const viewH = DESIGN_H * fit;
  return {
    scale: Math.round(scale * 1000) / 1000,
    tx: Math.round((viewW - DESIGN_W * scale) / 2 + viewport.x),
    ty: Math.round((viewH - DESIGN_H * scale) / 2 + viewport.y),
    height: Math.round(viewH),
  };
}
