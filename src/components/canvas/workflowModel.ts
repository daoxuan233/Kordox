/**
 * 自定义编排模板的纯函数模型（V1.1 · 开放式自定义编排；画布懒加载 chunk 内）。
 *
 * - 文案：节点类型 / 流转条件 / 写入权限 / 逻辑槽位的自然中文名称（不出现内部标识符）；内置模板的英文节点名
 *   在界面上显示为中文。
 * - 排布：按模板节点的 (x, y) 平移到画板内并留边；坐标重叠（新建草稿等）时按依赖层级自动排布。
 * - 连线：节点卡片四向端口之间的三次贝塞尔曲线（下行：下 → 上；回退：左侧外绕；同行：右 → 左）。
 * - 运行态：步骤按 step.workflowNodeId 归属到节点；回放 / 实时共用 canvasModel 的状态语气。
 * 本文件无 IO、无颜色字面量（FA-01）。
 */

import type {
  ReviewGateSpec,
  StepState,
  StepView,
  WorkflowEdge,
  WorkflowEdgeCondition,
  WorkflowNode,
  WorkflowNodeKind,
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

export const ROLE_SLOT_LABEL: Readonly<Record<string, string>> = {
  controller: '中控',
  lead: '主控',
  collaborator: '协同',
  executor: '执行',
};

export const ROLE_SLOTS: readonly string[] = ['controller', 'lead', 'collaborator', 'executor'];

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
  return Object.hasOwn(ROLE_SLOT_LABEL, slot) ? ROLE_SLOT_LABEL[slot] : slot;
}

const DRIVER_LABEL: Readonly<Record<string, string>> = {
  agy: 'Gemini（agy）',
  codex: 'Codex',
  claude: 'Claude',
};

export function driverLabel(driverId: string, customNames?: ReadonlyMap<string, string>): string {
  return customNames?.get(driverId) ?? (Object.hasOwn(DRIVER_LABEL, driverId) ? DRIVER_LABEL[driverId] : driverId);
}

/** 节点绑定摘要：「Codex · gpt-x @ local-win」；未绑定 = 自动匹配。 */
export function bindingSummary(node: Pick<WorkflowNode, 'binding'>, customNames?: ReadonlyMap<string, string>): string {
  const binding = node.binding;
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

/* ───────────────────────── 草稿 ───────────────────────── */

const DEFAULT_PROMPT: Readonly<Record<WorkflowNodeKind, string>> = {
  triage: '分析需求，明确目标、约束与验收标准。',
  proposal: '提出可行的设计方案，说明取舍与风险。',
  synthesis: '综合各方产出，形成统一结论与任务清单。',
  review: '逐项审阅上游产出，指出问题并给出通过或退回意见。',
  execute: '在隔离沙箱中按任务清单实现改动，并给出验证结果。',
  summarize: '汇总全过程的结论、产出与待决事项，向用户统一汇报。',
};

const DEFAULT_SLOT: Readonly<Record<WorkflowNodeKind, string>> = {
  triage: 'controller',
  proposal: 'lead',
  synthesis: 'lead',
  review: 'collaborator',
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
    roleSlot: DEFAULT_SLOT[kind],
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

/** 「新建空白流程」：需求分析 → 方案设计 → 最终汇报（3 节点，可直接保存）。 */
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
    isolation: { execution: 'sandbox', writeIsolation: 'write_lock' },
    updatedAt: 0,
  };
}
