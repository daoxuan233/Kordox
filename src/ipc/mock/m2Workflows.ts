/**
 * 开发态 mock：workflow_* 编排模板（V1.1 · 开放式自定义编排；M1-B11 起返回带 smdp 的模板文档）。
 *
 * - 内置黄金模板逐字段复刻 src-tauri/src/orchestrator/workflow.rs `builtin_layout_design_template()`
 *   （9 个节点 / 13 条连线 / 4 个门禁，updatedAt = 0；节点槽位为六槽位规范名）；
 * - 语义对齐 storage/repo/workflow_templates.rs：list 按「内置优先 → 名称 → ID」排序；内置模板不可保存 / 删除
 *   （INVALID_ARGUMENT）；clone 生成新 ID、去除首尾空白的名称、builtin = false；保存前按后端规则校验
 *   （src/lib/workflowGraph.ts）；不存在 → NOT_FOUND；保存时省略 smdp ≡ 沿用已存值（新模板取默认值）。
 * - 这是开发态模拟，**不是事实来源**。
 */

import {
  BUILTIN_WORKFLOW_ID,
  type AppErrorPayload,
  type ErrorCode,
  type ReviewGateSpec,
  type Role,
  type SmdpConfig,
  type StepKind,
  type StepPhase,
  type WorkflowEdge,
  type WorkflowEdgeCondition,
  type WorkflowNode,
  type WorkflowNodeKind,
  type WorkflowSaveTemplate,
  type WorkflowSlot,
  type WorkflowTemplateDocument,
} from '../types';
import { workflowIssue, type WorkflowIssue } from '../../lib/workflowGraph';

function fail(code: ErrorCode, message: string, detail?: unknown): never {
  const payload: AppErrorPayload = { code, message, retryable: false };
  if (detail !== undefined) payload.detail = detail;
  throw payload;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** = arr_types::template::SmdpConfig::default()（mode auto、无显式层、L3 自动消解）。 */
export function defaultSmdpConfig(): SmdpConfig {
  return { mode: 'auto', layers: [], l3AutoDismiss: true };
}

type NodeSeed = [
  id: string, label: string, kind: WorkflowNodeKind, slot: WorkflowSlot, prompt: string, x: number, y: number,
];

const BUILTIN_NODES: readonly NodeSeed[] = [
  ['dispatcher', 'Dispatcher', 'triage', 'controller', 'Assess the request and dispatch independent planning.', 380, 0],
  ['lead', 'Lead', 'proposal', 'planner', 'Develop the architecture and design proposal.', 130, 150],
  ['collaborator', 'Collaborator', 'proposal', 'reviewer', 'Develop an independent counterproposal.', 630, 150],
  ['r1', 'R1', 'review', 'reviewer', 'Cross-review both proposals and identify unresolved differences.', 380, 300],
  ['synthesis', 'Synthesis', 'synthesis', 'planner', 'Compare proposals, synthesize the design and issue task cards.', 380, 450],
  ['r2', 'R2', 'review', 'reviewer', 'Review each task card for scope and acceptance criteria.', 380, 600],
  [
    'executor', 'Executor', 'execute', 'executor',
    'Implement the approved task cards in the sandbox, including requested image assets.', 380, 750,
  ],
  ['r3', 'R3', 'review', 'planner', 'Review the delivered changes against the approved task cards.', 380, 900],
  ['summarize', 'Summarize', 'summarize', 'controller', 'Produce a single account of the results and outstanding decisions.', 380, 1050],
];

const BUILTIN_EDGES: ReadonlyArray<[from: string, to: string, condition: WorkflowEdgeCondition | null]> = [
  ['dispatcher', 'lead', null],
  ['dispatcher', 'collaborator', null],
  ['lead', 'r1', null],
  ['collaborator', 'r1', null],
  ['r1', 'lead', 'on_reject'],
  ['r1', 'collaborator', 'on_reject'],
  ['r1', 'synthesis', 'on_approve'],
  ['synthesis', 'r2', null],
  ['r2', 'synthesis', 'on_reject'],
  ['r2', 'executor', 'on_approve'],
  ['executor', 'r3', null],
  ['r3', 'executor', 'on_reject'],
  ['r3', 'summarize', 'on_approve'],
];

const BUILTIN_GATES: ReadonlyArray<[id: string, label: string, review: string, target: string]> = [
  ['r1-lead', 'R1', 'r1', 'lead'],
  ['r1-collaborator', 'R1', 'r1', 'collaborator'],
  ['r2', 'R2', 'r2', 'synthesis'],
  ['r3', 'R3', 'r3', 'executor'],
];

/** = workflow.rs `builtin_layout_design_template()`（文档形态：附默认 smdp）。 */
export function builtinLayoutDesignTemplate(): WorkflowTemplateDocument {
  const nodes: WorkflowNode[] = BUILTIN_NODES.map(([id, label, kind, slot, prompt, x, y]) => ({
    id,
    label,
    kind,
    slot,
    writePermission: kind === 'execute' ? 'sandbox_write' : 'read_only',
    promptTemplate: prompt,
    binding: null,
    x,
    y,
  }));
  const edges: WorkflowEdge[] = BUILTIN_EDGES.map(([from, to, condition]) => ({
    id: `${from}-${to}`,
    from,
    to,
    condition,
    label: null,
  }));
  const gates: ReviewGateSpec[] = BUILTIN_GATES.map(([id, label, reviewNodeId, targetNodeId]) => ({
    id,
    label,
    reviewNodeId,
    targetNodeId,
    maxRounds: 2,
    onExhausted: 'halt_for_user',
  }));
  return {
    id: BUILTIN_WORKFLOW_ID,
    name: 'Layout Design',
    description: 'Independent proposals, three review gates and a single dispatcher report.',
    builtin: true,
    dispatcher: { enabled: true, summaryModel: null, effort: null },
    nodes,
    edges,
    gates,
    isolation: { execution: 'sandbox', writeIsolation: 'write_lock' },
    updatedAt: 0,
    smdp: defaultSmdpConfig(),
  };
}

/** 与后端 invalid(...) 文案一致的英文消息（mock 只模拟后端，不负责界面文案）。 */
export function workflowIssueMessage(issue: WorkflowIssue): string {
  switch (issue.kind) {
    case 'template_id':
    case 'name':
      return 'A workflow requires a valid ID and a nonempty name';
    case 'node_id':
      return `Invalid or duplicate workflow node ID: ${issue.ref ?? ''}`;
    case 'node_value':
      return 'Workflow node coordinates and prompt must be valid';
    case 'no_output':
      return 'A workflow requires an execution or output node';
    case 'sandbox_limit':
      return 'Workflow exceeds the sandbox task card limit of 99';
    case 'unknown_node':
      return `Unknown workflow node: ${issue.ref ?? ''}`;
    case 'gate':
      return `Invalid review gate: ${issue.ref ?? ''}`;
    case 'edge':
      return `Invalid workflow edge: ${issue.ref ?? ''}`;
    case 'gate_path':
      return 'A review gate target must lead to its review node';
    case 'cycle':
      return 'Workflow dependencies contain an unbounded or interlocking review cycle';
  }
}

/** = dag_runtime.rs `step_kind`：可写节点一律记为沙箱执行步骤。 */
export function mockStepKind(node: Pick<WorkflowNode, 'kind' | 'writePermission'>): [StepPhase, StepKind] {
  if (node.writePermission === 'sandbox_write') return ['execution', 'execution'];
  switch (node.kind) {
    case 'triage':
      return ['triage', 'triage_review'];
    case 'proposal':
      return ['planning', 'proposal'];
    case 'synthesis':
      return ['planning', 'synthesis'];
    case 'review':
      return ['assign_tasks', 'r2_review'];
    case 'execute':
      return ['execution', 'proposal'];
    case 'summarize':
      return ['reporting', 'summary'];
  }
}

/** 槽位 → 角色：六槽位规范名与旧模板中的历史槽位名（= arr_types::template::workflow_slot 的别名表）。 */
const SLOT_ROLE: Readonly<Record<string, Role>> = {
  controller: 'controller',
  dispatcher: 'controller',
  planner: 'claude',
  lead: 'claude',
  reviewer: 'gemini',
  collaborator: 'gemini',
  synthesizer: 'claude',
  executor: 'codex',
  verifier: 'codex',
};

/** 逻辑槽位 → 角色（mock 近似 effects.rs `workflow_role`）。 */
export function mockWorkflowRole(node: Pick<WorkflowNode, 'kind' | 'slot' | 'writePermission'>): Role {
  const slot: Role | undefined =
    node.slot !== null && Object.hasOwn(SLOT_ROLE, node.slot) ? SLOT_ROLE[node.slot] : undefined;
  if (slot) return slot;
  if (node.writePermission === 'sandbox_write' || node.kind === 'execute') return 'codex';
  if (node.kind === 'review') return 'gemini';
  if (node.kind === 'triage' || node.kind === 'summarize') return 'controller';
  return 'claude';
}

const BUILTIN_IMMUTABLE = 'Built-in workflow templates are immutable. Clone the template to make changes.';

export interface WorkflowMockState {
  templates: Map<string, WorkflowTemplateDocument>;
  serial: number;
}

export function createWorkflowState(): WorkflowMockState {
  const builtin = builtinLayoutDesignTemplate();
  return { templates: new Map([[builtin.id, builtin]]), serial: 0 };
}

function requireTemplate(state: WorkflowMockState, id: unknown): WorkflowTemplateDocument {
  const template = typeof id === 'string' ? state.templates.get(id) : undefined;
  if (!template) fail('NOT_FOUND', 'Workflow template was not found', { id: id ?? null });
  return template;
}

function validate(template: WorkflowTemplateDocument): void {
  const issue = workflowIssue(template);
  if (issue) fail('INVALID_ARGUMENT', workflowIssueMessage(issue), { kind: issue.kind, ref: issue.ref });
}

function isTemplate(value: unknown): value is WorkflowSaveTemplate {
  const t = value as WorkflowSaveTemplate | null;
  return (
    typeof t === 'object' && t !== null && typeof t.id === 'string' && typeof t.name === 'string' &&
    Array.isArray(t.nodes) && Array.isArray(t.edges) && Array.isArray(t.gates) &&
    typeof t.dispatcher === 'object' && typeof t.isolation === 'object'
  );
}

export function workflowList(state: WorkflowMockState): WorkflowTemplateDocument[] {
  return [...state.templates.values()].sort(
    (a, b) =>
      Number(b.builtin) - Number(a.builtin) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

export function workflowGet(state: WorkflowMockState, id: unknown): WorkflowTemplateDocument {
  return requireTemplate(state, id);
}

export function workflowSave(state: WorkflowMockState, raw: unknown): WorkflowTemplateDocument {
  if (!isTemplate(raw)) fail('INVALID_ARGUMENT', 'A workflow template is required');
  if (raw.builtin || raw.id === BUILTIN_WORKFLOW_ID) fail('INVALID_ARGUMENT', BUILTIN_IMMUTABLE);
  const previous = state.templates.get(raw.id);
  if (previous?.builtin) fail('INVALID_ARGUMENT', BUILTIN_IMMUTABLE);
  const { smdp, ...graph } = clone(raw);
  const template: WorkflowTemplateDocument = {
    ...graph,
    description: raw.description ?? '',
    builtin: false,
    smdp: smdp ?? previous?.smdp ?? defaultSmdpConfig(),
  };
  validate(template);
  template.updatedAt = Date.now();
  state.templates.set(template.id, template);
  return template;
}

export function workflowClone(state: WorkflowMockState, sourceId: unknown, name: unknown): WorkflowTemplateDocument {
  const source = requireTemplate(state, sourceId);
  state.serial += 1;
  const template: WorkflowTemplateDocument = {
    ...clone(source),
    id: `wf-mock-${Date.now().toString(36)}-${state.serial}`,
    name: typeof name === 'string' ? name.trim() : '',
    builtin: false,
    updatedAt: Date.now(),
  };
  validate(template);
  state.templates.set(template.id, template);
  return template;
}

export function workflowDelete(state: WorkflowMockState, id: unknown): void {
  if (id === BUILTIN_WORKFLOW_ID) fail('INVALID_ARGUMENT', BUILTIN_IMMUTABLE);
  const template = requireTemplate(state, id);
  if (template.builtin) fail('INVALID_ARGUMENT', BUILTIN_IMMUTABLE);
  state.templates.delete(template.id);
}
