/**
 * 自定义编排模板的纯函数模型（V1.1 · 开放式自定义编排；画布懒加载 chunk 内）。
 *
 * - 文案：节点类型 / 流转条件 / 写入权限 / 逻辑槽位的自然中文名称（不出现内部标识符）；内置模板的英文节点名
 *   在界面上显示为中文。
 * - 排布：按模板节点的 (x, y) 平移到画板内并留边；坐标重叠（新建草稿等）时按依赖层级自动排布。
 * - 连线：节点卡片四向端口之间的三次贝塞尔曲线（下行：下 → 上；回退：左侧外绕；同行：右 → 左）。
 * - 运行态：步骤按 step.workflowNodeId 归属到节点；回放 / 实时共用 canvasModel 的状态语气。
 * - 审阅门禁（M0-F03）：新建默认「耗尽后暂停等待人工」+ 最多退回 2 轮；`maxRounds = 0` 表示不限（附成本与人工监督提醒）；
 *   「耗尽后带风险放行」必须带用户风险确认（riskAck.acknowledgedByUser），否则与后端一致按暂停处理；
 *   旧模板的 `continue`（已废弃）载入时迁移为 `halt_for_user` 并清除失效的 riskAck。
 * 本文件无 IO、无颜色字面量（FA-01）。
 */

import type {
  ReviewGateExhaustion,
  ReviewGateSpec,
  SmdpConfig,
  StepState,
  StepView,
  WorkflowEdge,
  WorkflowEdgeCondition,
  WorkflowNode,
  WorkflowNodeKind,
  WorkflowSlot,
  WorkflowTemplateSpec,
  WriteScope,
} from '../../ipc/types';
import type { CanvasTone, Point } from './canvasModel';

/* ───────────────────────── 文案 ───────────────────────── */

export const OFFICIAL_WORKFLOW_LABEL = '官方协作流程（默认）';

export const NODE_KIND_LABEL: Readonly<Record<WorkflowNodeKind, string>> = {
  triage: '需求分析',
  proposal: '方案设计',
  synthesis: '综合汇总',
  review: '交叉审阅',
  execute: '沙箱执行',
  summarize: '最终汇报',
};

export const NODE_KINDS: readonly WorkflowNodeKind[] = ['triage', 'proposal', 'synthesis', 'review', 'execute', 'summarize'];

export const EDGE_CONDITION_LABEL: Readonly<Record<WorkflowEdgeCondition, string>> = {
  always: '始终流转',
  on_approve: '审阅通过后',
  on_reject: '退回重做时',
  on_dispute: '存在分歧时',
};

export const EDGE_CONDITIONS: readonly WorkflowEdgeCondition[] = ['always', 'on_approve', 'on_reject', 'on_dispute'];

export const WRITE_SCOPE_LABEL: Readonly<Record<WriteScope, string>> = {
  read_only: '仅只读分析',
  sandbox_write: '允许在隔离沙箱修改代码',
};

export const SANDBOX_GUARD_NOTE = '仍受并发写锁与危险操作拦截保护';

/** 六个逻辑槽位的界面名称；旧模板的历史槽位名经 canonicalSlot 显示为对应槽位。 */
export const ROLE_SLOT_LABEL: Readonly<Record<string, string>> = {
  controller: '中控',
  planner: '规划',
  reviewer: '审查',
  synthesizer: '综合',
  executor: '执行',
  verifier: '验证',
};

/** 旧模板的历史槽位名 → 新槽位（与后端 arr-types · workflow_slot 同一映射）。 */
export const LEGACY_SLOT: Readonly<Record<string, WorkflowSlot>> = {
  dispatcher: 'controller',
  triage: 'controller',
  summarize: 'controller',
  claude: 'planner',
  lead: 'planner',
  gemini: 'reviewer',
  collaborator: 'reviewer',
  review: 'reviewer',
  synthesis: 'synthesizer',
  codex: 'executor',
  execute: 'executor',
  verify: 'verifier',
};

/** 历史槽位名换成对应的新槽位（保存时迁移）；其余原样返回。 */
export function canonicalSlot(slot: string | null): string | null {
  return slot !== null && Object.hasOwn(LEGACY_SLOT, slot) ? LEGACY_SLOT[slot] : slot;
}

/** 模板级评审多样性的缺省值（与后端 SmdpConfig::default 一致）。 */
export const DEFAULT_SMDP: SmdpConfig = { mode: 'auto', layers: [], l3AutoDismiss: true };

export const SLOT_REUSE_HINT =
  '逻辑槽位：按职能推荐设备与工具；缺少对应工具时会自动复用已就绪的工具分饰多角，并提示独立性降低。';

/** 内置模板节点的英文名 → 界面名称（复制后的模板沿用同样的显示）。 */
const BUILTIN_NODE_TITLE: Readonly<Record<string, string>> = {
  Dispatcher: '中控调度',
  Lead: '主控方案',
  Collaborator: '协同方案',
  R1: '方案互审',
  Synthesis: '综合与签发',
  R2: '任务卡审阅',
  Executor: '沙箱执行',
  R3: '交付审查',
  Summarize: '中控汇报',
};

export function nodeTitle(node: Pick<WorkflowNode, 'label' | 'kind'>): string {
  const label = node.label.trim();
  if (label === '') return NODE_KIND_LABEL[node.kind];
  return Object.hasOwn(BUILTIN_NODE_TITLE, label) ? BUILTIN_NODE_TITLE[label] : label;
}

export function slotLabel(slot: string | null): string | null {
  if (slot === null || slot === '') return null;
  const canonical = canonicalSlot(slot) ?? slot;
  return Object.hasOwn(ROLE_SLOT_LABEL, canonical) ? ROLE_SLOT_LABEL[canonical] : slot;
}

const DRIVER_LABEL: Readonly<Record<string, string>> = {
  agy: 'Gemini（agy）',
  codex: 'Codex',
  claude: 'Claude',
};

export function driverLabel(driverId: string, customNames?: ReadonlyMap<string, string>): string {
  return customNames?.get(driverId) ?? (Object.hasOwn(DRIVER_LABEL, driverId) ? DRIVER_LABEL[driverId] : driverId);
}

/** 节点绑定摘要：「Codex · gpt-x @ 设备 ID」；未绑定 = 自动匹配。 */
export function bindingSummary(node: Pick<WorkflowNode, 'binding'>, customNames?: ReadonlyMap<string, string>): string {
  const binding = node.binding;
  const seats = binding?.seats ?? [];
  if (seats.length > 0) return `${seats[0].aliasId} @ ${seats[0].deviceId}${seats.length > 1 ? ` +${seats.length - 1}` : ''}`;
  if (!binding || (!binding.driverId && !binding.deviceId && !binding.modelId)) return '自动匹配';
  const driver = binding.driverId ? driverLabel(binding.driverId, customNames) : '自动匹配执行器';
  const model = binding.modelId ? ` · ${binding.modelId}` : '';
  const device = binding.deviceId ? ` @ ${binding.deviceId}` : '';
  return `${driver}${model}${device}`;
}

/* ───────────────────────── 排布 ───────────────────────── */

export const CNODE_W = 208;
export const CNODE_H = 92;
const PAD_X = 40;
const PAD_Y = 36;
const MIN_W = 990;
const MIN_H = 420;
const LEVEL_GAP_Y = 150;
const COL_GAP_X = 240;

export interface NodeBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CustomLayout {
  width: number;
  height: number;
  boxes: Map<string, NodeBox>;
  /** 坐标重叠时按依赖层级自动排布。 */
  auto: boolean;
}

/** 依赖层级（只看非回退连线；有环时按出现顺序）。 */
export function nodeLevels(template: Pick<WorkflowTemplateSpec, 'nodes' | 'edges'>): Map<string, number> {
  const ids = template.nodes.map((node) => node.id);
  const level = new Map<string, number>(ids.map((id): [string, number] => [id, 0]));
  const forward = template.edges.filter(
    (edge) => edge.condition !== 'on_reject' && edge.condition !== 'on_dispute' && level.has(edge.from) && level.has(edge.to),
  );
  for (let pass = 0; pass < ids.length; pass += 1) {
    let changed = false;
    for (const edge of forward) {
      const next = (level.get(edge.from) ?? 0) + 1;
      if (next > (level.get(edge.to) ?? 0) && next < ids.length) {
        level.set(edge.to, next);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return level;
}

function overlapping(nodes: readonly WorkflowNode[]): boolean {
  const seen = new Set<string>();
  for (const node of nodes) {
    const key = `${Math.round(node.x / 40)}:${Math.round(node.y / 40)}`;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/** 按层级自动排布的模板坐标（编辑器「自动整理」与重叠时的显示共用）。 */
export function autoPositions(template: Pick<WorkflowTemplateSpec, 'nodes' | 'edges'>): Map<string, Point> {
  const levels = nodeLevels(template);
  const rows = new Map<number, string[]>();
  for (const node of template.nodes) {
    const level = levels.get(node.id) ?? 0;
    rows.set(level, [...(rows.get(level) ?? []), node.id]);
  }
  const widest = Math.max(1, ...[...rows.values()].map((row) => row.length));
  const out = new Map<string, Point>();
  for (const [level, row] of rows) {
    const offset = ((widest - row.length) * COL_GAP_X) / 2;
    row.forEach((id, i) => out.set(id, { x: offset + i * COL_GAP_X, y: level * LEVEL_GAP_Y }));
  }
  return out;
}

export function layoutCustom(template: Pick<WorkflowTemplateSpec, 'nodes' | 'edges'>): CustomLayout {
  const auto = template.nodes.length > 1 && overlapping(template.nodes);
  const positions: Map<string, Point> = auto
    ? autoPositions(template)
    : new Map(template.nodes.map((node): [string, Point] => [node.id, { x: node.x, y: node.y }]));
  const points = [...positions.values()];
  const minX = points.length > 0 ? Math.min(...points.map((p) => p.x)) : 0;
  const minY = points.length > 0 ? Math.min(...points.map((p) => p.y)) : 0;
  const maxX = points.length > 0 ? Math.max(...points.map((p) => p.x)) : 0;
  const maxY = points.length > 0 ? Math.max(...points.map((p) => p.y)) : 0;
  const contentW = maxX - minX + CNODE_W + PAD_X * 2;
  const contentH = maxY - minY + CNODE_H + PAD_Y * 2;
  const width = Math.max(MIN_W, Math.round(contentW));
  const height = Math.max(MIN_H, Math.round(contentH));
  const shiftX = (width - contentW) / 2;
  const boxes = new Map<string, NodeBox>();
  for (const [id, p] of positions) {
    boxes.set(id, {
      id,
      x: Math.round(p.x - minX + PAD_X + shiftX),
      y: Math.round(p.y - minY + PAD_Y),
      w: CNODE_W,
      h: CNODE_H,
    });
  }
  return { width, height, boxes, auto };
}

/* ───────────────────────── 连线几何 ───────────────────────── */

export interface EdgeGeometry {
  d: string;
  mid: Point;
  /** 回退（目标在上方）连线，画成左侧外绕的虚线。 */
  back: boolean;
}

function r1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function edgeGeometry(from: NodeBox, to: NodeBox): EdgeGeometry {
  let p0: Point;
  let p3: Point;
  let c1: Point;
  let c2: Point;
  let back = false;
  if (to.y >= from.y + from.h) {
    p0 = { x: from.x + from.w / 2, y: from.y + from.h };
    p3 = { x: to.x + to.w / 2, y: to.y };
    const reach = Math.max(28, (p3.y - p0.y) * 0.5);
    c1 = { x: p0.x, y: p0.y + reach };
    c2 = { x: p3.x, y: p3.y - reach };
  } else if (to.y + to.h <= from.y) {
    back = true;
    p0 = { x: from.x, y: from.y + from.h / 2 };
    p3 = { x: to.x, y: to.y + to.h / 2 };
    const out = Math.min(Math.max(48, (p0.y - p3.y) * 0.35), 120);
    c1 = { x: p0.x - out, y: p0.y };
    c2 = { x: p3.x - out, y: p3.y };
  } else if (to.x >= from.x) {
    p0 = { x: from.x + from.w, y: from.y + from.h / 2 };
    p3 = { x: to.x, y: to.y + to.h / 2 };
    const reach = Math.max(24, (p3.x - p0.x) * 0.4);
    c1 = { x: p0.x + reach, y: p0.y };
    c2 = { x: p3.x - reach, y: p3.y };
  } else {
    p0 = { x: from.x, y: from.y + from.h / 2 };
    p3 = { x: to.x + to.w, y: to.y + to.h / 2 };
    const reach = Math.max(24, (p0.x - p3.x) * 0.4);
    c1 = { x: p0.x - reach, y: p0.y };
    c2 = { x: p3.x + reach, y: p3.y };
  }
  const pt = (p: Point): string => `${r1(p.x)} ${r1(p.y)}`;
  const mid = {
    x: r1(0.125 * p0.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * p3.x),
    y: r1(0.125 * p0.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * p3.y),
  };
  return { d: `M ${pt(p0)} C ${pt(c1)}, ${pt(c2)}, ${pt(p3)}`, mid, back };
}

export function conditionOf(edge: Pick<WorkflowEdge, 'condition'>): WorkflowEdgeCondition {
  return edge.condition ?? 'always';
}

/* ───────────────────────── 运行态 ───────────────────────── */

export interface CustomNodeRuntime {
  steps: StepView[];
  latest: StepView | null;
  running: boolean;
}

export function customNodeRuntime(nodeId: string, steps: readonly StepView[]): CustomNodeRuntime {
  const own = steps.filter((step) => step.workflowNodeId === nodeId).sort((a, b) => a.seq - b.seq);
  const running = own.filter((step) => step.state === 'running');
  const latest = running.length > 0 ? running[running.length - 1] : (own[own.length - 1] ?? null);
  return { steps: own, latest, running: running.length > 0 };
}

export interface CustomPill {
  text: string;
  tone: CanvasTone;
  stepId: string | null;
}

export function customStepText(
  state: StepState,
  attempt: number,
  labels: Readonly<Record<StepState, string>>,
): string {
  return attempt > 1 ? `第 ${attempt} 次 · ${labels[state]}` : labels[state];
}

export function customNodePill(
  runtime: CustomNodeRuntime | null,
  labels: Readonly<Record<StepState, string>>,
  tones: Readonly<Record<StepState, CanvasTone>>,
): CustomPill {
  const latest = runtime?.latest ?? null;
  if (!latest) return { text: '本次未派发', tone: 'idle', stepId: null };
  const attempts = runtime?.steps.filter((step) => step.state !== 'skipped').length ?? 1;
  return { text: customStepText(latest.state, attempts, labels), tone: tones[latest.state], stepId: latest.id };
}

/** 门禁当前轮次：退回目标被执行的次数 − 1（未开始为 0）。 */
export function gateRound(gate: Pick<ReviewGateSpec, 'targetNodeId'>, steps: readonly StepView[]): number {
  const runs = steps.filter((step) => step.workflowNodeId === gate.targetNodeId && step.state !== 'skipped').length;
  return Math.max(0, runs - 1);
}

/* ───────────────────────── 审阅门禁：耗尽策略 · 不限轮 · 风险确认（M0-F03） ───────────────────────── */

/** 门禁上的用户风险确认（= bindings ReviewRiskAck）。 */
export type GateRiskAck = NonNullable<ReviewGateSpec['riskAck']>;

/** 编辑器可选择的耗尽策略；旧值 `continue` 只用于读取，不能再选择或保存。 */
export type GateExhaustionChoice = Exclude<ReviewGateExhaustion, 'continue'>;

/** 新建门禁默认值（= 后端 ReviewGateSpec 默认）：最多退回 2 轮，耗尽后暂停等待人工。 */
export const GATE_DEFAULT_ROUNDS = 2;
export const GATE_DEFAULT_EXHAUSTION: GateExhaustionChoice = 'halt_for_user';
/** `maxRounds = 0` 表示不限退回轮次（后端 `max_rounds == 0` 时永远重试，轮次不会耗尽）。 */
export const GATE_ROUNDS_UNLIMITED = 0;

export const GATE_EXHAUSTION_CHOICES: readonly GateExhaustionChoice[] = ['halt_for_user', 'accept_with_risk'];

export const GATE_EXHAUSTION_LABEL: Readonly<Record<ReviewGateExhaustion, string>> = {
  halt_for_user: '耗尽后暂停等待人工（推荐）',
  accept_with_risk: '耗尽后带风险放行',
  continue: '耗尽后按当前结果继续（已废弃）',
};

/** 画布门禁徽标上的策略短标签（按运行时实际生效的策略显示）。 */
export const GATE_EXHAUSTION_TAG: Readonly<Record<GateExhaustionChoice, string>> = {
  halt_for_user: '耗尽暂停',
  accept_with_risk: '带风险放行',
};

export const GATE_UNLIMITED_TEXT = '不限';
export const GATE_UNLIMITED_NOTE =
  '不限制退回轮次可能产生高额调用成本，需配合人工监督：请留意运行进度与调用消耗，必要时手动停止编排。';
export const GATE_LEGACY_NOTE =
  '旧版「耗尽后按当前结果继续」策略已废弃：轮次用尽时不再自动放行，已自动改为「耗尽后暂停等待人工（推荐）」。';

export function isUnlimitedRounds(maxRounds: number): boolean {
  return maxRounds === GATE_ROUNDS_UNLIMITED;
}

/** 「不限」或「N 轮」（也用作轮数输入框的 aria-valuetext）。 */
export function gateRoundsText(maxRounds: number): string {
  return isUnlimitedRounds(maxRounds) ? GATE_UNLIMITED_TEXT : `${maxRounds} 轮`;
}

/**
 * 运行时实际生效的耗尽策略（= 后端 ReviewGateSpec::evaluate）：只有「带风险放行」且已由用户确认风险时才放行；
 * 旧值 `continue` 与未完成风险确认的「带风险放行」一律按暂停处理（不再把非暂停视为自动放行）。
 */
export function effectiveExhaustion(gate: Pick<ReviewGateSpec, 'onExhausted' | 'riskAck'>): GateExhaustionChoice {
  return gate.onExhausted === 'accept_with_risk' && gate.riskAck?.acknowledgedByUser === true
    ? 'accept_with_risk'
    : 'halt_for_user';
}

/** 风险确认摘要：是否已确认、阻塞级问题是否一并放行。 */
export function riskAckText(ack: GateRiskAck | null | undefined): string {
  if (ack?.acknowledgedByUser !== true) return '尚未确认风险（运行时按暂停处理）';
  return ack.includeBlocking ? '已确认风险 · 连带忽略阻塞级问题' : '已确认风险 · 阻塞级问题仍暂停';
}

/**
 * 门禁徽标文本。蓝图：「退回 X · 最多 N 轮」/「退回 X · 不限轮」；
 * 实时 / 回放（round 非 null）：「退回 X · r / N 轮」/「退回 X · 已第 r 轮 / 不限」。
 */
export function gateBadgeText(gate: Pick<ReviewGateSpec, 'maxRounds'>, target: string, round: number | null): string {
  if (isUnlimitedRounds(gate.maxRounds)) {
    return round === null ? `退回 ${target} · 不限轮` : `退回 ${target} · 已第 ${round} 轮 / 不限`;
  }
  return round === null ? `退回 ${target} · 最多 ${gate.maxRounds} 轮` : `退回 ${target} · ${round} / ${gate.maxRounds} 轮`;
}

/** 运行态是否已到退回上限（不限轮永不触顶）。 */
export function gateAtLimit(gate: Pick<ReviewGateSpec, 'maxRounds'>, round: number | null): boolean {
  return round !== null && !isUnlimitedRounds(gate.maxRounds) && round >= gate.maxRounds;
}

/** 门禁的完整说明（悬停提示 / 无障碍描述）：实际耗尽策略（含旧值与未确认时的降级）+ 不限轮成本提醒。 */
export function gateHint(gate: Pick<ReviewGateSpec, 'maxRounds' | 'onExhausted' | 'riskAck'>): string {
  const parts: string[] = [];
  if (gate.onExhausted === 'continue') {
    parts.push('旧版「耗尽后按当前结果继续」策略已废弃，运行时按暂停处理；进入「编辑流程」并保存即可完成迁移');
  } else if (effectiveExhaustion(gate) === 'accept_with_risk') {
    parts.push(`退回轮次用尽后带风险放行（${riskAckText(gate.riskAck)}），相关任务卡标记「带风险通过」并写入审计`);
  } else if (gate.onExhausted === 'accept_with_risk') {
    parts.push('已选择带风险放行但尚未完成风险确认，运行时按暂停处理');
  } else {
    parts.push('退回轮次用尽后暂停，等你决定是否继续');
  }
  if (isUnlimitedRounds(gate.maxRounds)) parts.push(GATE_UNLIMITED_NOTE);
  return parts.join('；');
}

/**
 * 写入耗尽策略：「带风险放行」必须附带用户确认（acknowledgedByUser = true），否则回落为暂停；
 * 暂停时清除 riskAck（取消风险确认不留下任何确认痕迹）。
 */
export function withExhaustion(
  gate: ReviewGateSpec,
  choice: GateExhaustionChoice,
  ack: GateRiskAck | null = null,
): ReviewGateSpec {
  const next: ReviewGateSpec = { ...gate };
  delete next.riskAck;
  if (choice === 'accept_with_risk' && ack?.acknowledgedByUser === true) {
    return { ...next, onExhausted: 'accept_with_risk', riskAck: { ...ack, acknowledgedByUser: true } };
  }
  return { ...next, onExhausted: 'halt_for_user' };
}

/** 新建门禁：缺省最多退回 2 轮、耗尽后暂停等待人工。 */
export function newReviewGate(
  init: Pick<ReviewGateSpec, 'id' | 'label' | 'reviewNodeId' | 'targetNodeId'> & Partial<Pick<ReviewGateSpec, 'maxRounds'>>,
  choice: GateExhaustionChoice = GATE_DEFAULT_EXHAUSTION,
  ack: GateRiskAck | null = null,
): ReviewGateSpec {
  return withExhaustion(
    {
      id: init.id,
      label: init.label,
      reviewNodeId: init.reviewNodeId,
      targetNodeId: init.targetNodeId,
      maxRounds: init.maxRounds ?? GATE_DEFAULT_ROUNDS,
      onExhausted: GATE_DEFAULT_EXHAUSTION,
    },
    choice,
    ack,
  );
}

/** 仍使用已废弃 `continue` 策略的门禁 ID。 */
export function legacyExhaustionGates(template: Pick<WorkflowTemplateSpec, 'gates'>): string[] {
  return template.gates.filter((gate) => gate.onExhausted === 'continue').map((gate) => gate.id);
}

/** 旧模板迁移：`continue` → `halt_for_user`（同时清除随之失效的 riskAck）；没有旧值时原样返回同一对象。 */
export function migrateLegacyGates<T extends Pick<WorkflowTemplateSpec, 'gates'>>(
  template: T,
): { template: T; migrated: string[] } {
  const migrated = legacyExhaustionGates(template);
  if (migrated.length === 0) return { template, migrated };
  return {
    template: {
      ...template,
      gates: template.gates.map((gate) => (gate.onExhausted === 'continue' ? withExhaustion(gate, 'halt_for_user') : gate)),
    },
    migrated,
  };
}

/** 保存前规整：除「带风险放行」外一律写成暂停策略且不携带 riskAck（旧值 continue 不会再被保存）。 */
export function gatesForSave(gates: readonly ReviewGateSpec[]): ReviewGateSpec[] {
  return gates.map((gate) => (gate.onExhausted === 'accept_with_risk' ? gate : withExhaustion(gate, 'halt_for_user')));
}

/* ───────────────────────── 草稿 ───────────────────────── */

const DEFAULT_PROMPT: Readonly<Record<WorkflowNodeKind, string>> = {
  triage: '分析需求，明确目标、约束与验收标准。',
  proposal: '提出可行的设计方案，说明取舍与风险。',
  synthesis: '综合各方产出，形成统一结论与任务清单。',
  review: '逐项审阅上游产出，指出问题并给出通过或退回意见。',
  execute: '在隔离沙箱中按任务清单实现改动，并给出验证结果。',
  summarize: '汇总全过程的结论、产出与待决事项，向用户统一汇报。',
};

const DEFAULT_SLOT: Readonly<Record<WorkflowNodeKind, WorkflowSlot>> = {
  triage: 'controller',
  proposal: 'planner',
  synthesis: 'synthesizer',
  review: 'reviewer',
  execute: 'executor',
  summarize: 'controller',
};

export function uniqueId(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const stem = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'node';
  if (!used.has(stem)) return stem;
  let n = 2;
  while (used.has(`${stem}-${n}`)) n += 1;
  return `${stem}-${n}`;
}

export function newWorkflowNode(kind: WorkflowNodeKind, taken: Iterable<string>, position: Point): WorkflowNode {
  return {
    id: uniqueId(kind, taken),
    label: NODE_KIND_LABEL[kind],
    kind,
    slot: DEFAULT_SLOT[kind],
    writePermission: kind === 'execute' ? 'sandbox_write' : 'read_only',
    promptTemplate: DEFAULT_PROMPT[kind],
    binding: null,
    x: Math.round(position.x),
    y: Math.round(position.y),
  };
}

export function newWorkflowId(): string {
  return `wf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 「新建空白流程」：需求分析 → 方案设计 → 最终汇报（3 节点，可直接保存）。
 * 写入隔离默认「卡级隔离工作区」（git_worktree）；单写锁与「直接写入工作区」只能在编辑器中显式改选。
 */
export function blankWorkflow(name: string): WorkflowTemplateSpec {
  const triage = newWorkflowNode('triage', [], { x: 0, y: 0 });
  const proposal = newWorkflowNode('proposal', [triage.id], { x: 0, y: LEVEL_GAP_Y });
  const summary = newWorkflowNode('summarize', [triage.id, proposal.id], { x: 0, y: LEVEL_GAP_Y * 2 });
  return {
    id: newWorkflowId(),
    name,
    description: '',
    builtin: false,
    dispatcher: { enabled: true, summaryModel: null, effort: null },
    nodes: [triage, proposal, summary],
    edges: [
      { id: `${triage.id}-${proposal.id}`, from: triage.id, to: proposal.id, condition: null, label: null },
      { id: `${proposal.id}-${summary.id}`, from: proposal.id, to: summary.id, condition: null, label: null },
    ],
    gates: [],
    isolation: { execution: 'sandbox', writeIsolation: 'git_worktree' },
    updatedAt: 0,
  };
}
