/**
 * 编排模板图校验（纯函数，无 IO）。
 *
 * 规则逐条对齐 src-tauri/src/orchestrator/workflow.rs `WorkflowGraph::build`（后端保存时同样校验，这里只用于提前提示）：
 *   - 模板与节点 ID：1–64 位小写字母 / 数字 / `_` / `-`，节点 ID 不重复；名称非空；坐标有限、提示词不含 NUL；
 *   - 至少一个产出节点（执行 / 综合汇总 / 最终汇报）；可写节点不超过 99 个；
 *   - 审阅门禁：审阅节点必须是「交叉审阅」类型、与退回目标不同、同一对只能有一个门禁、最大退回轮数 0–5
 *     （0 = 不限，与后端 B04 `max_rounds > 5` 才拒绝一致）；
 *   - 连线：ID 非空不重复、不连自身；带条件的连线只能从审阅节点出发；被门禁覆盖的「退回 / 分歧」连线是回路，
 *     不计入依赖；其余依赖必须无环，门禁目标必须能走到它的审阅节点，且回路区域与下游交错后仍无环。
 *
 * 只被开发态 mock 与按需加载的编排编辑器引用，不进入入口包（FA-13）。
 */

import type { WorkflowTemplateSpec } from '../ipc/types';

export type WorkflowIssueKind =
  | 'template_id'
  | 'name'
  | 'node_id'
  | 'node_value'
  | 'no_output'
  | 'sandbox_limit'
  | 'unknown_node'
  | 'gate'
  | 'edge'
  | 'cycle'
  | 'gate_path';

export interface WorkflowIssue {
  kind: WorkflowIssueKind;
  /** 相关的节点 / 连线 / 门禁 ID（若有）。 */
  ref: string | null;
}

export const WORKFLOW_ID_RE = /^[a-z0-9_-]{1,64}$/;
/** 最大退回轮数下限：0 表示不限（后端 ReviewGateSpec::evaluate 中 `max_rounds == 0` 永远重试）。 */
export const GATE_ROUNDS_MIN = 0;
export const GATE_ROUNDS_MAX = 5;
export const SANDBOX_NODE_LIMIT = 99;

function reachable(graph: readonly number[][], start: number): Set<number> {
  const found = new Set<number>();
  const pending = [start];
  while (pending.length > 0) {
    const node = pending.pop() as number;
    if (found.has(node)) continue;
    found.add(node);
    pending.push(...graph[node]);
  }
  return found;
}

/** Kahn 拓扑排序；有环时返回 null。 */
export function topoOrder(graph: readonly number[][]): number[] | null {
  const degree = graph.map(() => 0);
  for (const list of graph) for (const to of list) degree[to] += 1;
  const ready = degree.flatMap((d, i) => (d === 0 ? [i] : []));
  const order: number[] = [];
  while (ready.length > 0) {
    const node = ready.shift() as number;
    order.push(node);
    for (const to of graph[node]) {
      degree[to] -= 1;
      if (degree[to] === 0) ready.push(to);
    }
  }
  return order.length === graph.length ? order : null;
}

/** 依赖图（去掉被门禁覆盖的退回 / 分歧回路）：forward[i] = i 的直接下游节点下标。 */
export function dependencyGraph(template: Pick<WorkflowTemplateSpec, 'nodes' | 'edges' | 'gates'>): number[][] {
  const index = new Map(template.nodes.map((node, i) => [node.id, i] as const));
  const pairs = new Set(template.gates.map((gate) => `${gate.reviewNodeId}\u0000${gate.targetNodeId}`));
  const forward: number[][] = template.nodes.map(() => []);
  for (const edge of template.edges) {
    const from = index.get(edge.from);
    const to = index.get(edge.to);
    if (from === undefined || to === undefined || from === to) continue;
    const condition = edge.condition ?? 'always';
    if ((condition === 'on_reject' || condition === 'on_dispute') && pairs.has(`${edge.from}\u0000${edge.to}`)) continue;
    forward[from].push(to);
  }
  return forward;
}

/** 返回第一个违反后端规则的问题；全部通过返回 null。 */
export function workflowIssue(template: WorkflowTemplateSpec): WorkflowIssue | null {
  const issue = (kind: WorkflowIssueKind, ref: string | null = null): WorkflowIssue => ({ kind, ref });
  if (!WORKFLOW_ID_RE.test(template.id)) return issue('template_id', template.id);
  if (template.name.trim() === '') return issue('name');
  const index = new Map<string, number>();
  for (const [i, node] of template.nodes.entries()) {
    if (!WORKFLOW_ID_RE.test(node.id) || index.has(node.id)) return issue('node_id', node.id);
    index.set(node.id, i);
    if (!Number.isFinite(node.x) || !Number.isFinite(node.y) || node.promptTemplate.includes('\0')) {
      return issue('node_value', node.id);
    }
  }
  if (!template.nodes.some((n) => n.kind === 'execute' || n.kind === 'synthesis' || n.kind === 'summarize')) {
    return issue('no_output');
  }
  if (template.nodes.filter((n) => n.writePermission === 'sandbox_write').length > SANDBOX_NODE_LIMIT) {
    return issue('sandbox_limit');
  }

  const gateIds = new Set<string>();
  const pairs = new Set<string>();
  const gates: Array<{ review: number; target: number }> = [];
  for (const gate of template.gates) {
    const review = index.get(gate.reviewNodeId);
    const target = index.get(gate.targetNodeId);
    if (review === undefined) return issue('unknown_node', gate.reviewNodeId);
    if (target === undefined) return issue('unknown_node', gate.targetNodeId);
    const key = `${review}:${target}`;
    if (
      gate.id === '' ||
      gateIds.has(gate.id) ||
      !Number.isInteger(gate.maxRounds) ||
      gate.maxRounds < GATE_ROUNDS_MIN ||
      gate.maxRounds > GATE_ROUNDS_MAX ||
      review === target ||
      template.nodes[review].kind !== 'review' ||
      pairs.has(key)
    ) {
      return issue('gate', gate.id);
    }
    gateIds.add(gate.id);
    pairs.add(key);
    gates.push({ review, target });
  }

  const forward: number[][] = template.nodes.map(() => []);
  const backward: number[][] = template.nodes.map(() => []);
  const deps: Array<{ from: number; to: number }> = [];
  const edgeIds = new Set<string>();
  for (const edge of template.edges) {
    const from = index.get(edge.from);
    const to = index.get(edge.to);
    if (from === undefined) return issue('unknown_node', edge.from);
    if (to === undefined) return issue('unknown_node', edge.to);
    const condition = edge.condition ?? 'always';
    if (
      edge.id === '' ||
      edgeIds.has(edge.id) ||
      from === to ||
      (condition !== 'always' && template.nodes[from].kind !== 'review')
    ) {
      return issue('edge', edge.id);
    }
    edgeIds.add(edge.id);
    if ((condition === 'on_reject' || condition === 'on_dispute') && pairs.has(`${from}:${to}`)) continue;
    forward[from].push(to);
    backward[to].push(from);
    deps.push({ from, to });
  }
  if (topoOrder(forward) === null) return issue('cycle');

  const members: Array<Set<number>> = [];
  for (const [i, gate] of gates.entries()) {
    const descendants = reachable(forward, gate.target);
    if (!descendants.has(gate.review)) return issue('gate_path', template.gates[i].id);
    const ancestors = reachable(backward, gate.review);
    members.push(new Set([...descendants].filter((node) => ancestors.has(node))));
  }
  // 审阅仍可能退回时，回路区域内的产出不能先流出区域（与后端一致：审阅节点成为这些下游的隐含前置）
  for (const dep of deps) {
    for (const [i, gate] of gates.entries()) {
      if (dep.from !== gate.review && members[i].has(dep.from) && !members[i].has(dep.to)) {
        forward[gate.review].push(dep.to);
      }
    }
  }
  if (topoOrder(forward) === null) return issue('cycle');
  return null;
}
