/**
 * 可视化编排编辑器（V1.1 · 开放式自定义编排；由 TopologyCanvas 以 React.lazy 按需加载，独立 chunk）。
 *
 *   ┌ 名称 / 说明 ……………………………………………… [自动整理] [保存编排] [退出编辑] ┐
 *   │ 添加节点：[需求分析] [方案设计] [综合汇总] [交叉审阅] [沙箱执行] [最终汇报]   │
 *   │ ┌ 画板：拖动节点抬头移动位置；点击节点在右侧编辑属性 ┐ ┌ 节点属性侧栏 ┐       │
 *   │ 连线：上游 ▾ 下游 ▾ 条件 ▾ [添加连线] · 连线列表（删除）                       │
 *   │ 审阅门禁：审阅节点 ▾ 退回目标 ▾ 最大退回轮数 1–5 [添加门禁] · 门禁列表          │
 *   └──────────────────────────────────────────────────────────────────────────┘
 *
 * - 只编辑用户自建模板（内置模板由工具栏引导复制）；保存前做与后端相同的图校验并给出中文提示，
 *   通过后经 state/workflows.saveWorkflow（workflow_save）落库。
 * - 写入权限为「允许在隔离沙箱修改代码」的节点运行时仍强制经过写隔离、危险操作拦截与合入前确认。
 * - 颜色只来自 CSS 变量（FA-01）；SVG 不带颜色属性。
 */

import '../../styles/workflow-editor.css';
import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { Check, LayoutGrid, Link2, Plus, ShieldCheck, Trash2, X } from 'lucide-react';
import { Icon } from '../Icon';
import type { WorkflowEdgeCondition, WorkflowNode, WorkflowNodeKind, WorkflowTemplateSpec } from '../../ipc/types';
import { GATE_ROUNDS_MAX, GATE_ROUNDS_MIN, workflowIssue, type WorkflowIssue } from '../../lib/workflowGraph';
import { useCliStatusStore } from '../../state/cliStatus';
import { useCustomDriversStore } from '../../state/customDrivers';
import { useWorkflowsStore } from '../../state/workflows';
import { WorkflowNodeDrawer, type ChoiceOption } from './WorkflowNodeDrawer';
import {
  CNODE_H,
  CNODE_W,
  EDGE_CONDITIONS,
  EDGE_CONDITION_LABEL,
  NODE_KINDS,
  NODE_KIND_LABEL,
  autoPositions,
  bindingSummary,
  conditionOf,
  edgeGeometry,
  newWorkflowNode,
  nodeTitle,
  uniqueId,
  type NodeBox,
} from './workflowModel';

export interface WorkflowEditorProps {
  template: WorkflowTemplateSpec;
  onClose: () => void;
}

const PAD = 48;
const BUILTIN_DRIVERS: readonly ChoiceOption[] = [
  { id: 'agy', label: 'Gemini（agy）' },
  { id: 'codex', label: 'Codex' },
  { id: 'claude', label: 'Claude' },
];

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function clampRounds(value: number): number {
  if (!Number.isFinite(value)) return GATE_ROUNDS_MIN;
  return Math.min(GATE_ROUNDS_MAX, Math.max(GATE_ROUNDS_MIN, Math.round(value)));
}

const ISSUE_TEXT: Readonly<Record<WorkflowIssue['kind'], string>> = {
  template_id: '流程标识无效，请重新创建流程',
  name: '请填写流程名称',
  node_id: '节点标识无效或重复',
  node_value: '节点坐标或职责提示词无效',
  no_output: '至少需要一个「沙箱执行」「综合汇总」或「最终汇报」节点',
  sandbox_limit: '允许修改代码的节点最多 99 个',
  unknown_node: '连线或审阅门禁引用了不存在的节点',
  gate: '审阅门禁无效：审阅节点必须是「交叉审阅」，退回目标不能是自身，最大退回轮数为 1–5',
  edge: '有连线无效：带条件的连线只能从「交叉审阅」节点出发',
  cycle: '依赖关系形成了循环；需要退回重做时，请为该审阅添加审阅门禁',
  gate_path: '审阅门禁的退回目标必须能沿连线流转到该审阅节点',
};

/** 保存前校验（中文提示）；通过返回 null。 */
export function editorProblem(draft: WorkflowTemplateSpec): string | null {
  if (draft.name.trim() === '') return '请填写流程名称';
  if (draft.nodes.length === 0) return '请至少添加一个节点';
  const unnamed = draft.nodes.find((node) => node.label.trim() === '');
  if (unnamed) return `有一个「${NODE_KIND_LABEL[unnamed.kind]}」节点没有填写名称`;
  if (draft.nodes.length > 1) {
    const linked = new Set(draft.edges.flatMap((edge) => [edge.from, edge.to]));
    const isolated = draft.nodes.find((node) => !linked.has(node.id));
    if (isolated) return `节点「${nodeTitle(isolated)}」没有任何连线，请连接上下游或删除它`;
  }
  const issue = workflowIssue({ ...draft, name: draft.name.trim() });
  return issue ? ISSUE_TEXT[issue.kind] : null;
}

interface Drag {
  id: string;
  pointerId: number;
  startX: number;
  startY: number;
  nodeX: number;
  nodeY: number;
}

export function WorkflowEditor({ template, onClose }: WorkflowEditorProps) {
  const [draft, setDraft] = useState<WorkflowTemplateSpec>(() => clone(template));
  const [selectedId, setSelectedId] = useState<string | null>(template.nodes[0]?.id ?? null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmExit, setConfirmExit] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null);
  const [edgeFrom, setEdgeFrom] = useState('');
  const [edgeTo, setEdgeTo] = useState('');
  const [edgeCondition, setEdgeCondition] = useState<WorkflowEdgeCondition>('always');
  const [gateReview, setGateReview] = useState('');
  const [gateTarget, setGateTarget] = useState('');
  const [gateRounds, setGateRounds] = useState(2);
  const [origin, setOrigin] = useState(() => ({
    x: Math.min(0, ...template.nodes.map((node) => node.x)),
    y: Math.min(0, ...template.nodes.map((node) => node.y)),
  }));
  const dragRef = useRef<Drag | null>(null);

  const customDrivers = useCustomDriversStore((state) => state.drivers);
  const cliNodes = useCliStatusStore((state) => state.nodes);
  useEffect(() => {
    void useCustomDriversStore.getState().load();
  }, []);

  const drivers = useMemo<ChoiceOption[]>(
    () => [
      ...BUILTIN_DRIVERS,
      ...customDrivers
        .filter((driver) => driver.enabled)
        .map((driver) => ({ id: driver.spec.id, label: `${driver.spec.displayName}（自定义）` })),
    ],
    [customDrivers],
  );
  const driverNames = useMemo(() => new Map(drivers.map((item): [string, string] => [item.id, item.label])), [drivers]);
  const devices = useMemo<ChoiceOption[]>(
    () => (cliNodes ?? []).filter((node) => node.enabled).map((node) => ({ id: node.id, label: node.display })),
    [cliNodes],
  );

  const titles = useMemo(() => new Map(draft.nodes.map((node): [string, string] => [node.id, nodeTitle(node)])), [draft.nodes]);
  const title = (id: string): string => titles.get(id) ?? id;
  const reviewNodes = draft.nodes.filter((node) => node.kind === 'review');
  const selected = draft.nodes.find((node) => node.id === selectedId) ?? null;

  const boxes = useMemo(() => {
    const map = new Map<string, NodeBox>();
    for (const node of draft.nodes) {
      map.set(node.id, { id: node.id, x: node.x - origin.x + PAD, y: node.y - origin.y + PAD, w: CNODE_W, h: CNODE_H });
    }
    return map;
  }, [draft.nodes, origin]);
  const boardW = Math.max(960, ...[...boxes.values()].map((box) => box.x + box.w + PAD));
  const boardH = Math.max(420, ...[...boxes.values()].map((box) => box.y + box.h + PAD));

  const update = (fn: (current: WorkflowTemplateSpec) => WorkflowTemplateSpec): void => {
    setDraft(fn);
    setDirty(true);
    setConfirmExit(false);
  };

  const patchNode = (id: string, patch: Partial<WorkflowNode>): void => {
    update((current) => ({ ...current, nodes: current.nodes.map((node) => (node.id === id ? { ...node, ...patch } : node)) }));
  };

  const addNode = (kind: WorkflowNodeKind): void => {
    const maxY = draft.nodes.length > 0 ? Math.max(...draft.nodes.map((node) => node.y)) : -150;
    const node = newWorkflowNode(
      kind,
      draft.nodes.map((item) => item.id),
      { x: origin.x + (draft.nodes.length % 4) * 240, y: maxY + 150 },
    );
    update((current) => ({ ...current, nodes: [...current.nodes, node] }));
    setSelectedId(node.id);
    setMessage({ text: `已添加「${node.label}」节点`, tone: 'ok' });
  };

  const removeNode = (id: string): void => {
    update((current) => ({
      ...current,
      nodes: current.nodes.filter((node) => node.id !== id),
      edges: current.edges.filter((edge) => edge.from !== id && edge.to !== id),
      gates: current.gates.filter((gate) => gate.reviewNodeId !== id && gate.targetNodeId !== id),
    }));
    setSelectedId(null);
    setMessage({ text: `已删除节点「${title(id)}」及其连线`, tone: 'ok' });
  };

  const addEdge = (): void => {
    const from = draft.nodes.find((node) => node.id === edgeFrom);
    if (!from || !draft.nodes.some((node) => node.id === edgeTo)) {
      setMessage({ text: '请选择上游节点和下游节点', tone: 'err' });
      return;
    }
    if (edgeFrom === edgeTo) {
      setMessage({ text: '不能把节点连接到它自己', tone: 'err' });
      return;
    }
    if (edgeCondition !== 'always' && from.kind !== 'review') {
      setMessage({ text: '带条件的连线只能从「交叉审阅」节点出发', tone: 'err' });
      return;
    }
    if (draft.edges.some((edge) => edge.from === edgeFrom && edge.to === edgeTo && conditionOf(edge) === edgeCondition)) {
      setMessage({ text: '这条连线已经存在', tone: 'err' });
      return;
    }
    const id = uniqueId(`${edgeFrom}-${edgeTo}`, draft.edges.map((edge) => edge.id));
    update((current) => ({
      ...current,
      edges: [
        ...current.edges,
        { id, from: edgeFrom, to: edgeTo, condition: edgeCondition === 'always' ? null : edgeCondition, label: null },
      ],
    }));
    setMessage({ text: `已连接「${title(edgeFrom)}」→「${title(edgeTo)}」`, tone: 'ok' });
  };

  const removeEdge = (id: string): void => {
    update((current) => ({ ...current, edges: current.edges.filter((edge) => edge.id !== id) }));
  };

  const addGate = (): void => {
    const review = draft.nodes.find((node) => node.id === gateReview);
    if (!review || review.kind !== 'review') {
      setMessage({ text: '请选择一个「交叉审阅」节点作为审阅节点', tone: 'err' });
      return;
    }
    if (!draft.nodes.some((node) => node.id === gateTarget) || gateTarget === gateReview) {
      setMessage({ text: '请选择审阅节点之外的退回目标', tone: 'err' });
      return;
    }
    if (draft.gates.some((gate) => gate.reviewNodeId === gateReview && gate.targetNodeId === gateTarget)) {
      setMessage({ text: '这个审阅门禁已经存在', tone: 'err' });
      return;
    }
    const gateId = uniqueId(`${gateReview}-${gateTarget}`, draft.gates.map((gate) => gate.id));
    const maxRounds = clampRounds(gateRounds);
    update((current) => {
      const hasLoop = current.edges.some(
        (edge) => edge.from === gateReview && edge.to === gateTarget && conditionOf(edge) === 'on_reject',
      );
      const edges = hasLoop
        ? current.edges
        : [
            ...current.edges,
            {
              id: uniqueId(`${gateReview}-${gateTarget}-reject`, current.edges.map((edge) => edge.id)),
              from: gateReview,
              to: gateTarget,
              condition: 'on_reject' as const,
              label: null,
            },
          ];
      return {
        ...current,
        edges,
        gates: [
          ...current.gates,
          {
            id: gateId,
            label: title(gateReview),
            reviewNodeId: gateReview,
            targetNodeId: gateTarget,
            maxRounds,
            onExhausted: 'halt_for_user',
          },
        ],
      };
    });
    setMessage({ text: `已添加审阅门禁：最多退回 ${maxRounds} 轮`, tone: 'ok' });
  };

  const setGateMax = (id: string, value: number): void => {
    update((current) => ({
      ...current,
      gates: current.gates.map((gate) => (gate.id === id ? { ...gate, maxRounds: clampRounds(value) } : gate)),
    }));
  };

  const removeGate = (id: string): void => {
    update((current) => ({ ...current, gates: current.gates.filter((gate) => gate.id !== id) }));
  };

  const tidy = (): void => {
    const positions = autoPositions(draft);
    update((current) => ({
      ...current,
      nodes: current.nodes.map((node) => {
        const p = positions.get(node.id);
        return p ? { ...node, x: Math.round(p.x), y: Math.round(p.y) } : node;
      }),
    }));
    setOrigin({ x: 0, y: 0 });
  };

  const save = async (): Promise<void> => {
    const problem = editorProblem(draft);
    if (problem) {
      setMessage({ text: problem, tone: 'err' });
      return;
    }
    setSaving(true);
    const result = await useWorkflowsStore.getState().saveWorkflow({ ...draft, name: draft.name.trim(), builtin: false });
    setSaving(false);
    if (!result.ok) {
      setMessage({ text: `保存失败：${result.error.message}`, tone: 'err' });
      return;
    }
    setDraft(clone(result.value));
    setDirty(false);
    setMessage({ text: '已保存编排，下次「编排协作」将按此流程运行', tone: 'ok' });
  };

  const exit = (): void => {
    if (dirty && !confirmExit) {
      setConfirmExit(true);
      return;
    }
    onClose();
  };

  /* ── 拖动节点抬头移动位置 ── */
  const onNodePointerDown = (node: WorkflowNode, event: PointerEvent<HTMLElement>): void => {
    if (event.button !== 0) return;
    setSelectedId(node.id);
    dragRef.current = {
      id: node.id,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      nodeX: node.x,
      nodeY: node.y,
    };
    if (typeof event.currentTarget.setPointerCapture === 'function') event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onNodePointerMove = (event: PointerEvent<HTMLElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const x = Math.max(origin.x - PAD + 8, Math.round(drag.nodeX + event.clientX - drag.startX));
    const y = Math.max(origin.y - PAD + 8, Math.round(drag.nodeY + event.clientY - drag.startY));
    patchNode(drag.id, { x, y });
  };
  const endNodeDrag = (): void => {
    dragRef.current = null;
  };

  return (
    <section className="wfe" aria-label="编辑流程" data-workflow-id={draft.id} data-dirty={dirty ? 'true' : 'false'}>
      <header className="wfe-head">
        <div className="wfe-meta">
          <input
            className="wfe-input wfe-name"
            aria-label="流程名称"
            value={draft.name}
            maxLength={80}
            onChange={(event) => update((current) => ({ ...current, name: event.target.value }))}
          />
          <input
            className="wfe-input"
            aria-label="流程说明"
            placeholder="一句话说明这个流程适合做什么（可选）"
            value={draft.description}
            maxLength={200}
            onChange={(event) => update((current) => ({ ...current, description: event.target.value }))}
          />
        </div>
        <div className="wfe-head-actions">
          <button type="button" className="btn-subtle btn-sm" onClick={tidy}>
            <Icon icon={LayoutGrid} size="xs" />
            自动整理
          </button>
          <button type="button" className="btn-subtle btn-sm wfe-primary" disabled={saving} onClick={() => void save()}>
            <Icon icon={Check} size="xs" />
            保存编排
          </button>
          <button type="button" className="btn-subtle btn-sm" onClick={exit}>
            <Icon icon={X} size="xs" />
            {confirmExit ? '放弃修改并退出' : '退出编辑'}
          </button>
        </div>
      </header>

      {message && (
        <p className={`wfe-msg${message.tone === 'err' ? ' is-err' : ''}`} role={message.tone === 'err' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {confirmExit && (
        <p className="wfe-msg is-err" role="alert">
          有尚未保存的修改：再点一次「放弃修改并退出」将丢弃这些修改。
        </p>
      )}

      <div className="wfe-palette" role="group" aria-label="添加节点">
        <span className="wfe-label">添加节点</span>
        {NODE_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            className="btn-subtle btn-sm"
            aria-label={`添加${NODE_KIND_LABEL[kind]}节点`}
            onClick={() => addNode(kind)}
          >
            <Icon icon={Plus} size="xs" />
            {NODE_KIND_LABEL[kind]}
          </button>
        ))}
      </div>

      <div className="wfe-main">
        <div className="wfe-board-wrap">
          <div
            className="wfe-board"
            role="group"
            aria-label={`编辑画板 · ${draft.nodes.length} 个节点`}
            style={{ width: boardW, height: boardH }}
          >
            <svg className="wfe-edges" viewBox={`0 0 ${boardW} ${boardH}`} aria-hidden="true" focusable="false">
              <defs>
                <marker
                  id={`wfe-ah-${draft.id}`}
                  className="dag-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto"
                >
                  <path d="M0 1.5 L8.5 5 L0 8.5 z" />
                </marker>
              </defs>
              {draft.edges.map((edge) => {
                const from = boxes.get(edge.from);
                const to = boxes.get(edge.to);
                if (!from || !to) return null;
                const geometry = edgeGeometry(from, to);
                const condition = conditionOf(edge);
                const dashed = geometry.back || condition === 'on_reject' || condition === 'on_dispute';
                return (
                  <path
                    key={edge.id}
                    className={`edge-path cdag-edge cond-${condition}${dashed ? ' dashed' : ''}`}
                    d={geometry.d}
                    data-edge={edge.id}
                    markerEnd={`url(#wfe-ah-${draft.id})`}
                  />
                );
              })}
            </svg>
            {draft.nodes.map((node) => {
              const box = boxes.get(node.id);
              if (!box) return null;
              const sandbox = node.writePermission === 'sandbox_write';
              return (
                <article
                  key={node.id}
                  className={`wfe-node kind-${node.kind}${node.id === selectedId ? ' is-selected' : ''}${sandbox ? ' is-sandbox' : ''}`}
                  data-node={node.id}
                  style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
                >
                  <div
                    className="wfe-node-handle"
                    title="拖动可移动位置"
                    onPointerDown={(event) => onNodePointerDown(node, event)}
                    onPointerMove={onNodePointerMove}
                    onPointerUp={endNodeDrag}
                    onPointerCancel={endNodeDrag}
                  >
                    <span>{NODE_KIND_LABEL[node.kind]}</span>
                    {sandbox && <Icon icon={ShieldCheck} size="xs" label="允许在隔离沙箱修改代码" />}
                  </div>
                  <button
                    type="button"
                    className="wfe-node-body"
                    aria-pressed={node.id === selectedId}
                    aria-label={`选择节点 ${title(node.id)}`}
                    onClick={() => setSelectedId(node.id)}
                  >
                    <span className="wfe-node-title">{title(node.id)}</span>
                    <span className="wfe-node-sub">{bindingSummary(node, driverNames)}</span>
                  </button>
                </article>
              );
            })}
          </div>
        </div>

        {selected ? (
          <WorkflowNodeDrawer
            node={selected}
            drivers={drivers}
            devices={devices}
            onChange={(patch) => patchNode(selected.id, patch)}
            onDelete={() => removeNode(selected.id)}
          />
        ) : (
          <aside className="wfe-drawer is-empty" aria-label="节点属性">
            <p className="wfe-empty">点击画板上的节点，在这里编辑名称、写入权限、职责提示词与执行器。</p>
          </aside>
        )}
      </div>

      <div className="wfe-section" role="group" aria-label="连线">
        <h4 className="wfe-section-title">
          <Icon icon={Link2} size="xs" />
          连线
        </h4>
        <div className="wfe-form">
          <select className="wfe-input" aria-label="上游节点" value={edgeFrom} onChange={(event) => setEdgeFrom(event.target.value)}>
            <option value="">选择上游节点</option>
            {draft.nodes.map((node) => (
              <option key={node.id} value={node.id}>
                {title(node.id)}
              </option>
            ))}
          </select>
          <span aria-hidden="true">→</span>
          <select className="wfe-input" aria-label="下游节点" value={edgeTo} onChange={(event) => setEdgeTo(event.target.value)}>
            <option value="">选择下游节点</option>
            {draft.nodes.map((node) => (
              <option key={node.id} value={node.id}>
                {title(node.id)}
              </option>
            ))}
          </select>
          <select
            className="wfe-input"
            aria-label="流转条件"
            value={edgeCondition}
            onChange={(event) => setEdgeCondition(event.target.value as WorkflowEdgeCondition)}
          >
            {EDGE_CONDITIONS.map((condition) => (
              <option key={condition} value={condition}>
                {EDGE_CONDITION_LABEL[condition]}
              </option>
            ))}
          </select>
          <button type="button" className="btn-subtle btn-sm" onClick={addEdge}>
            添加连线
          </button>
        </div>
        {draft.edges.length === 0 ? (
          <p className="wfe-empty">还没有连线：选择上游与下游节点后添加。</p>
        ) : (
          <ul className="wfe-list" aria-label="连线列表">
            {draft.edges.map((edge) => (
              <li key={edge.id} data-edge-item={edge.id}>
                <span>
                  {title(edge.from)} → {title(edge.to)} · {EDGE_CONDITION_LABEL[conditionOf(edge)]}
                </span>
                <button
                  type="button"
                  className="icon-btn sm"
                  aria-label={`删除连线 ${title(edge.from)} → ${title(edge.to)}`}
                  onClick={() => removeEdge(edge.id)}
                >
                  <Icon icon={Trash2} size="xs" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="wfe-section" role="group" aria-label="审阅门禁">
        <h4 className="wfe-section-title">审阅门禁</h4>
        <div className="wfe-form">
          <select className="wfe-input" aria-label="审阅节点" value={gateReview} onChange={(event) => setGateReview(event.target.value)}>
            <option value="">选择审阅节点</option>
            {reviewNodes.map((node) => (
              <option key={node.id} value={node.id}>
                {title(node.id)}
              </option>
            ))}
          </select>
          <select className="wfe-input" aria-label="退回目标" value={gateTarget} onChange={(event) => setGateTarget(event.target.value)}>
            <option value="">选择退回目标</option>
            {draft.nodes
              .filter((node) => node.id !== gateReview)
              .map((node) => (
                <option key={node.id} value={node.id}>
                  {title(node.id)}
                </option>
              ))}
          </select>
          <label className="wfe-inline-field">
            <span className="wfe-label">最大退回轮数</span>
            <input
              className="wfe-input wfe-rounds"
              type="number"
              aria-label="最大退回轮数"
              min={GATE_ROUNDS_MIN}
              max={GATE_ROUNDS_MAX}
              value={gateRounds}
              onChange={(event) => setGateRounds(clampRounds(Number(event.target.value)))}
            />
          </label>
          <button type="button" className="btn-subtle btn-sm" onClick={addGate}>
            添加门禁
          </button>
        </div>
        {reviewNodes.length === 0 && <p className="wfe-empty">需要先添加「交叉审阅」节点才能设置审阅门禁。</p>}
        {draft.gates.length > 0 && (
          <ul className="wfe-list" aria-label="门禁列表">
            {draft.gates.map((gate) => (
              <li key={gate.id} data-gate-item={gate.id}>
                <span>
                  「{title(gate.reviewNodeId)}」不通过时退回「{title(gate.targetNodeId)}」
                </span>
                <input
                  className="wfe-input wfe-rounds"
                  type="number"
                  aria-label={`「${title(gate.reviewNodeId)}」退回「${title(gate.targetNodeId)}」的最大轮数`}
                  min={GATE_ROUNDS_MIN}
                  max={GATE_ROUNDS_MAX}
                  value={gate.maxRounds}
                  onChange={(event) => setGateMax(gate.id, Number(event.target.value))}
                />
                <button
                  type="button"
                  className="icon-btn sm"
                  aria-label={`删除门禁 ${title(gate.reviewNodeId)} → ${title(gate.targetNodeId)}`}
                  onClick={() => removeGate(gate.id)}
                >
                  <Icon icon={Trash2} size="xs" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <p className="wfe-foot">
        <Icon icon={ShieldCheck} size="xs" />
        无论如何编排，允许修改代码的节点始终在隔离沙箱中运行，并受并发写锁、危险操作拦截与合入前确认保护。
      </p>
    </section>
  );
}
