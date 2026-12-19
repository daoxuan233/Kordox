/**
 * 可视化编排编辑器（V1.1 · 开放式自定义编排；由 TopologyCanvas 以 React.lazy 按需加载，独立 chunk）。
 *
 *   ┌ 名称 / 说明 ……………………………………………… [自动整理] [保存编排] [退出编辑] ┐
 *   │ 添加节点：[需求分析] [方案设计] [综合汇总] [交叉审阅] [沙箱执行] [最终汇报]   │
 *   │ ┌ 画板：拖动节点抬头移动位置；点击节点在右侧编辑属性 ┐ ┌ 节点属性侧栏 ┐       │
 *   │ 连线：上游 ▾ 下游 ▾ 条件 ▾ [添加连线] · 连线列表（删除）                       │
 *   │ 审阅门禁：审阅节点 ▾ 退回目标 ▾ 最大退回轮数 0–5 耗尽策略 ▾ [添加门禁] · 门禁列表 │
 *   └──────────────────────────────────────────────────────────────────────────┘
 *
 * - 只编辑用户自建模板（内置模板由工具栏引导复制）；保存前做与后端相同的图校验并给出中文提示，
 *   通过后经 state/workflows.saveWorkflow（workflow_save）落库。
 * - 写入权限为「允许在隔离沙箱修改代码」的节点运行时仍强制经过写隔离、危险操作拦截与合入前确认。
 * - 审阅门禁（M0-F03 · unified-plan §2.4.4）：
 *   - 新建门禁默认「耗尽后暂停等待人工（推荐）」、最多退回 2 轮；轮数 0 = 不限（显示「不限」并附成本与人工监督提醒）。
 *   - 新建区与门禁列表均可改耗尽策略；改选「耗尽后带风险放行」时弹出风险确认（ConfirmGate，role="alertdialog"）：
 *     必须勾选「我已知晓风险」才写入 `riskAck.acknowledgedByUser = true`，「连带忽略阻塞级问题」（includeBlocking）是
 *     独立勾选项、默认不勾；点击「取消」或按 Esc（输入法组字期间不响应）回退为暂停策略，且不写入 riskAck。
 *   - 旧模板的 `continue`（已废弃）载入时自动转为暂停策略并横幅提示，提醒「保存编排」同步；废弃策略不会再被保存。
 * - 颜色只来自 CSS 变量（FA-01）；SVG 不带颜色属性。
 */

import '../../styles/workflow-editor.css';
import { useEffect, useId, useMemo, useRef, useState, type PointerEvent } from 'react';
import { Check, LayoutGrid, Link2, Plus, ShieldAlert, ShieldCheck, Trash2, TriangleAlert, X } from 'lucide-react';
import { Icon } from '../Icon';
import { ConfirmGate } from '../common/ConfirmGate';
import type {
  OrchestrationRunView,
  ReviewGateSpec,
  SmdpConfig,
  StepKind,
  WorkflowEdgeCondition,
  WorkflowNode,
  WorkflowNodeKind,
  WorkflowTemplateSpec,
} from '../../ipc/types';
import { GATE_ROUNDS_MAX, GATE_ROUNDS_MIN, workflowIssue, type WorkflowIssue } from '../../lib/workflowGraph';
import { useAliasesStore } from '../../state/aliases';
import { useCliStatusStore } from '../../state/cliStatus';
import { useCustomDriversStore } from '../../state/customDrivers';
import { directWriteWorkflows, useOrchestrationStore } from '../../state/orchestration';
import { useWorkspaceStore } from '../../state/projects';
import { useUiStore, type SeatSectionRequest } from '../../state/ui';
import { useWorkflowsStore } from '../../state/workflows';
import type { VerifyCardTarget } from '../drawer-sections/VerifierSection';
import { WorkflowNodeDrawer, type ChoiceOption } from './WorkflowNodeDrawer';
import {
  CNODE_H,
  CNODE_W,
  DEFAULT_SMDP,
  EDGE_CONDITIONS,
  EDGE_CONDITION_LABEL,
  GATE_DEFAULT_EXHAUSTION,
  GATE_DEFAULT_ROUNDS,
  GATE_EXHAUSTION_CHOICES,
  GATE_EXHAUSTION_LABEL,
  GATE_LEGACY_NOTE,
  GATE_UNLIMITED_NOTE,
  GATE_UNLIMITED_TEXT,
  NODE_KINDS,
  NODE_KIND_LABEL,
  autoPositions,
  bindingSummary,
  canonicalSlot,
  conditionOf,
  edgeGeometry,
  gateRoundsText,
  gatesForSave,
  isUnlimitedRounds,
  migrateLegacyGates,
  newReviewGate,
  newWorkflowNode,
  nodeTitle,
  riskAckText,
  uniqueId,
  withExhaustion,
  type GateExhaustionChoice,
  type GateRiskAck,
  type NodeBox,
} from './workflowModel';

export interface WorkflowEditorProps {
  template: WorkflowTemplateSpec;
  onClose: () => void;
  /** 外部调用方传入的当前运行与运行中的任务卡（透传到节点属性侧栏的验证要求小节）。 */
  runId?: string | null;
  card?: VerifyCardTarget | null;
}

/** 编辑中的模板：保留模板级评审多样性（workflow_list / workflow_get 返回的模板文档带 smdp）。 */
type EditorDraft = WorkflowTemplateSpec & { smdp?: SmdpConfig };

const PAD = 48;
const BUILTIN_DRIVERS: readonly ChoiceOption[] = [
  { id: 'agy', label: 'Gemini（agy）' },
  { id: 'codex', label: 'Codex' },
  { id: 'claude', label: 'Claude' },
];

/** 风险确认框文案（单测以此为准）。 */
export const RISK_CONFIRM_COPY = {
  action: '耗尽后带风险放行',
  impact:
    '审阅退回轮次用尽后，若审阅仍要求修改，将不再暂停等你决定，而是直接放行当前产出并继续流转；相关任务卡会标记「带风险通过」，放行记录写入审计。',
  acknowledge: '我已知晓风险：轮次用尽后将带风险放行，不再暂停等待人工',
  includeBlocking: '连带忽略阻塞级问题',
  includeBlockingHint:
    '勾选后，审阅判定为「阻断」时也会在轮次用尽后放行；不勾选则阻塞级问题仍暂停等你决定。此项与「我已知晓风险」相互独立。',
  confirm: '确认带风险放行',
  cancel: '取消',
} as const;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** 最大退回轮数：0 = 不限、1–5 为上限（与后端一致）；非数值时回到默认 2 轮。 */
export function clampRounds(value: number): number {
  if (!Number.isFinite(value)) return GATE_DEFAULT_ROUNDS;
  return Math.min(GATE_ROUNDS_MAX, Math.max(GATE_ROUNDS_MIN, Math.round(value)));
}

/** 输入框原始值 → 轮数；清空输入时保持原值（不把「清空」误当成 0 = 不限）。 */
function parseRounds(raw: string, current: number): number {
  return raw.trim() === '' ? current : clampRounds(Number(raw));
}

const ISSUE_TEXT: Readonly<Record<WorkflowIssue['kind'], string>> = {
  template_id: '流程标识无效，请重新创建流程',
  name: '请填写流程名称',
  node_id: '节点标识无效或重复',
  node_value: '节点坐标或职责提示词无效',
  no_output: '至少需要一个「沙箱执行」「综合汇总」或「最终汇报」节点',
  sandbox_limit: '允许修改代码的节点最多 99 个',
  unknown_node: '连线或审阅门禁引用了不存在的节点',
  gate: '审阅门禁无效：审阅节点必须是「交叉审阅」，退回目标不能是自身，最大退回轮数为 0（不限）–5',
  edge: '有连线无效：带条件的连线只能从「交叉审阅」节点出发',
  cycle: '依赖关系形成了循环；需要退回重做时，请为该审阅添加审阅门禁',
  gate_path: '审阅门禁的退回目标必须能沿连线流转到该审阅节点',
};

function gateRoute(draft: Pick<WorkflowTemplateSpec, 'nodes'>, gate: Pick<ReviewGateSpec, 'reviewNodeId' | 'targetNodeId'>): string {
  const name = (id: string): string => {
    const node = draft.nodes.find((item) => item.id === id);
    return node ? nodeTitle(node) : id;
  };
  return `「${name(gate.reviewNodeId)}」→「${name(gate.targetNodeId)}」`;
}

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
  const legacy = draft.gates.find((gate) => gate.onExhausted === 'continue');
  if (legacy) return `审阅门禁 ${gateRoute(draft, legacy)} 仍使用已废弃的「耗尽后按当前结果继续」策略，请重新选择耗尽策略`;
  const unacked = draft.gates.find(
    (gate) => gate.onExhausted === 'accept_with_risk' && gate.riskAck?.acknowledgedByUser !== true,
  );
  if (unacked) return `审阅门禁 ${gateRoute(draft, unacked)} 选择了「耗尽后带风险放行」，但尚未完成风险确认`;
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

/** 风险确认框的对象：新建区的待添加门禁，或门禁列表中的某个门禁。 */
type RiskTarget = { kind: 'new' } | { kind: 'gate'; id: string };

function UnlimitedNote({ testId }: { testId: string }) {
  return (
    <p className="wfe-gate-cost" role="note" data-testid={testId}>
      <Icon icon={TriangleAlert} size="xs" />
      <span>
        <strong>不限退回轮次</strong>
        {GATE_UNLIMITED_NOTE}
      </span>
    </p>
  );
}

interface RiskConfirmProps {
  target: string;
  unlimited: boolean;
  includeBlocking: boolean;
  onIncludeBlocking: (value: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}

/** 「耗尽后带风险放行」风险确认：必须勾选知晓风险；阻塞级问题是独立勾选项；取消 / Esc 回退。 */
function RiskConfirm({ target, unlimited, includeBlocking, onIncludeBlocking, onCancel, onConfirm }: RiskConfirmProps) {
  const hintId = useId();
  return (
    <ConfirmGate
      className="wfe-risk"
      action={RISK_CONFIRM_COPY.action}
      target={target}
      impact={RISK_CONFIRM_COPY.impact}
      risk={
        <>
          <p>审阅结论无法解析时一律暂停，不受此策略影响；阻塞级问题默认仍会暂停，除非勾选「{RISK_CONFIRM_COPY.includeBlocking}」。</p>
          {unlimited && <p>当前不限退回轮次，轮次不会用尽；设定 1–5 轮上限后此策略才会生效。</p>}
        </>
      }
      acknowledge={RISK_CONFIRM_COPY.acknowledge}
      busy={false}
      confirmLabel={RISK_CONFIRM_COPY.confirm}
      cancelLabel={RISK_CONFIRM_COPY.cancel}
      onCancel={onCancel}
      onConfirm={() => {
        onConfirm();
        return Promise.resolve();
      }}
    >
      <div className="wfe-risk-option">
        <label className="confirm-gate-ack wfe-risk-blocking">
          <input
            type="checkbox"
            checked={includeBlocking}
            aria-describedby={hintId}
            onChange={(event) => onIncludeBlocking(event.target.checked)}
          />
          {RISK_CONFIRM_COPY.includeBlocking}
        </label>
        <p className="wfe-risk-hint" id={hintId}>
          {RISK_CONFIRM_COPY.includeBlockingHint}
        </p>
      </div>
    </ConfirmGate>
  );
}

const SEAT_REVIEW_KINDS: ReadonlySet<StepKind> = new Set<StepKind>(['r1_review', 'r2_review', 'r3_review']);

/**
 * M1-F05 · 席位定位请求 → 本模板中的目标节点：请求指明且存在于本模板的节点；否则由任务卡经本模板最近一次运行中
 * 该卡最近的评审步骤（workflowNodeId）解析；仍无法确定时取第一个交叉审阅节点；都没有时为 null。
 */
export function seatNodeOf(
  request: SeatSectionRequest,
  template: Pick<WorkflowTemplateSpec, 'id' | 'nodes'>,
  runs: readonly OrchestrationRunView[],
): string | null {
  const has = (id: string | undefined): id is string => id !== undefined && template.nodes.some((node) => node.id === id);
  if (has(request.nodeId)) return request.nodeId;
  if (request.cardKey) {
    const run = runs
      .filter((item) => (item.workflowTemplate?.id ?? item.workflowId) === template.id)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    const card = run?.taskCards.find((item) => item.cardKey === request.cardKey);
    const step =
      run && card
        ? [...run.steps].reverse().find((item) => item.taskCardId === card.id && SEAT_REVIEW_KINDS.has(item.kind))
        : undefined;
    const target = step?.workflowNodeId;
    if (has(target)) return target;
  }
  return template.nodes.find((node) => node.kind === 'review')?.id ?? null;
}

export function WorkflowEditor({ template, onClose, runId = null, card = null }: WorkflowEditorProps) {
  // 载入即迁移旧值 continue → halt_for_user（只迁移一次；迁移后视为未保存的修改）
  const [initial] = useState(() => migrateLegacyGates(clone(template as EditorDraft)));
  const [draft, setDraft] = useState<EditorDraft>(initial.template);
  const [direct, setDirect] = useState(() => directWriteWorkflows.has(template.id));
  const [legacyGates, setLegacyGates] = useState<string[]>(initial.migrated);
  const [selectedId, setSelectedId] = useState<string | null>(template.nodes[0]?.id ?? null);
  const [dirty, setDirty] = useState(initial.migrated.length > 0);
  const [saving, setSaving] = useState(false);
  const [confirmExit, setConfirmExit] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null);
  const [edgeFrom, setEdgeFrom] = useState('');
  const [edgeTo, setEdgeTo] = useState('');
  const [edgeCondition, setEdgeCondition] = useState<WorkflowEdgeCondition>('always');
  const [gateReview, setGateReview] = useState('');
  const [gateTarget, setGateTarget] = useState('');
  const [gateRounds, setGateRounds] = useState(GATE_DEFAULT_ROUNDS);
  const [gateChoice, setGateChoice] = useState<GateExhaustionChoice>(GATE_DEFAULT_EXHAUSTION);
  const [gateAck, setGateAck] = useState<GateRiskAck | null>(null);
  const [riskPrompt, setRiskPrompt] = useState<RiskTarget | null>(null);
  const [riskBlocking, setRiskBlocking] = useState(false);
  const [origin, setOrigin] = useState(() => ({
    x: Math.min(0, ...template.nodes.map((node) => node.x)),
    y: Math.min(0, ...template.nodes.map((node) => node.y)),
  }));
  const dragRef = useRef<Drag | null>(null);
  const roundsHintId = useId();

  const customDrivers = useCustomDriversStore((state) => state.drivers);
  const cliNodes = useCliStatusStore((state) => state.nodes);
  const aliases = useAliasesStore((state) => state.snapshot?.aliases);
  const projectId = useWorkspaceStore((state) => state.activeProjectId);
  useEffect(() => {
    void useCustomDriversStore.getState().load();
  }, []);

  // M1-F05：顶栏模型独立性胶囊「更换审查席位」的定位请求——目标为本模板时消费一次，选中对应节点、打开属性侧栏并
  // 以 focusSection = 'seat' 定位到席位小节（每次请求递增序号，同一节点再次请求也会重新定位）
  const seatRequest = useUiStore((state) => state.seatSectionRequest);
  const runs = useOrchestrationStore((state) => state.runs);
  const sessionId = useWorkspaceStore((state) => state.activeSessionId);
  const [seatFocus, setSeatFocus] = useState<{ nodeId: string; key: number } | null>(null);
  useEffect(() => {
    if (seatRequest === null || seatRequest.templateId !== template.id) return;
    useUiStore.getState().consumeSeatSectionRequest();
    const sessionRuns = Object.values(runs).filter((run) => run.sessionId === sessionId);
    const nodeId = seatNodeOf(seatRequest, draft, sessionRuns);
    if (nodeId === null) return;
    setSelectedId(nodeId);
    setSeatFocus((previous) => ({ nodeId, key: (previous?.key ?? 0) + 1 }));
  }, [seatRequest, template.id, draft, runs, sessionId]);
  // 定位只生效一次：选中其他节点后撤销定位标记，之后再选回该节点不会重复跳转
  useEffect(() => {
    if (seatFocus !== null && selectedId !== seatFocus.nodeId) setSeatFocus(null);
  }, [selectedId, seatFocus]);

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
  const legacyNames = legacyGates.flatMap((id) => {
    const gate = draft.gates.find((item) => item.id === id);
    return gate ? [`「${title(gate.reviewNodeId)}」→「${title(gate.targetNodeId)}」`] : [];
  });

  const boxes = useMemo(() => {
    const map = new Map<string, NodeBox>();
    for (const node of draft.nodes) {
      map.set(node.id, { id: node.id, x: node.x - origin.x + PAD, y: node.y - origin.y + PAD, w: CNODE_W, h: CNODE_H });
    }
    return map;
  }, [draft.nodes, origin]);
  const boardW = Math.max(960, ...[...boxes.values()].map((box) => box.x + box.w + PAD));
  const boardH = Math.max(420, ...[...boxes.values()].map((box) => box.y + box.h + PAD));

  const update = (fn: (current: EditorDraft) => EditorDraft): void => {
    setDraft(fn);
    setDirty(true);
    setConfirmExit(false);
  };

  const patchNode = (id: string, patch: Partial<WorkflowNode>): void => {
    update((current) => ({ ...current, nodes: current.nodes.map((node) => (node.id === id ? { ...node, ...patch } : node)) }));
  };

  const patchGate = (id: string, fn: (gate: ReviewGateSpec) => ReviewGateSpec): void => {
    update((current) => ({ ...current, gates: current.gates.map((gate) => (gate.id === id ? fn(gate) : gate)) }));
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
    if (riskPrompt?.kind === 'gate' && draft.gates.some((gate) => gate.id === riskPrompt.id && (gate.reviewNodeId === id || gate.targetNodeId === id))) {
      setRiskPrompt(null);
    }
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

  /* ── 审阅门禁 ── */

  const openRisk = (target: RiskTarget): void => {
    setRiskBlocking(false);
    setRiskPrompt(target);
  };

  const chooseNewExhaustion = (choice: GateExhaustionChoice): void => {
    if (choice === 'accept_with_risk') {
      openRisk({ kind: 'new' });
      return;
    }
    if (riskPrompt?.kind === 'new') setRiskPrompt(null);
    setGateChoice('halt_for_user');
    setGateAck(null);
  };

  const chooseGateExhaustion = (gate: ReviewGateSpec, choice: GateExhaustionChoice): void => {
    if (choice === 'accept_with_risk') {
      openRisk({ kind: 'gate', id: gate.id });
      return;
    }
    if (riskPrompt?.kind === 'gate' && riskPrompt.id === gate.id) setRiskPrompt(null);
    patchGate(gate.id, (current) => withExhaustion(current, 'halt_for_user'));
  };

  /** 取消 / Esc：回退为「耗尽后暂停等待人工」，不写入 riskAck。 */
  const cancelRisk = (): void => {
    const target = riskPrompt;
    setRiskPrompt(null);
    if (!target) return;
    if (target.kind === 'new') {
      setGateChoice('halt_for_user');
      setGateAck(null);
    } else {
      const gate = draft.gates.find((item) => item.id === target.id);
      if (gate && (gate.onExhausted !== 'halt_for_user' || gate.riskAck !== undefined)) {
        patchGate(gate.id, (current) => withExhaustion(current, 'halt_for_user'));
      }
    }
    setMessage({ text: '已取消带风险放行：轮次用尽后仍暂停等待人工', tone: 'ok' });
  };

  const confirmRisk = (): void => {
    const target = riskPrompt;
    if (!target) return;
    const ack: GateRiskAck = { acknowledgedByUser: true, includeBlocking: riskBlocking };
    setRiskPrompt(null);
    if (target.kind === 'new') {
      setGateChoice('accept_with_risk');
      setGateAck(ack);
    } else {
      patchGate(target.id, (current) => withExhaustion(current, 'accept_with_risk', ack));
    }
    setMessage({ text: `已确认风险：轮次用尽后带风险放行（${riskAckText(ack)}）`, tone: 'ok' });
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
    const gate = newReviewGate(
      {
        id: uniqueId(`${gateReview}-${gateTarget}`, draft.gates.map((item) => item.id)),
        label: title(gateReview),
        reviewNodeId: gateReview,
        targetNodeId: gateTarget,
        maxRounds: clampRounds(gateRounds),
      },
      gateChoice,
      gateAck,
    );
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
      return { ...current, edges, gates: [...current.gates, gate] };
    });
    // 风险放行只对本次添加的门禁生效：添加后新建区回到安全默认
    setGateChoice(GATE_DEFAULT_EXHAUSTION);
    setGateAck(null);
    const rounds = isUnlimitedRounds(gate.maxRounds) ? '不限退回轮次' : `最多退回 ${gate.maxRounds} 轮`;
    setMessage({ text: `已添加审阅门禁：${rounds} · ${GATE_EXHAUSTION_LABEL[gate.onExhausted]}`, tone: 'ok' });
  };

  const setGateMax = (id: string, raw: string): void => {
    patchGate(id, (gate) => ({ ...gate, maxRounds: parseRounds(raw, gate.maxRounds) }));
  };

  const removeGate = (id: string): void => {
    if (riskPrompt?.kind === 'gate' && riskPrompt.id === id) setRiskPrompt(null);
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
    const smdp = draft.smdp ?? DEFAULT_SMDP;
    // 旧模板的历史槽位名按新槽位保存（与后端 workflow_slot 同一映射）；模板级评审多样性一并保存
    const result = await useWorkflowsStore.getState().saveWorkflow({
      ...draft,
      name: draft.name.trim(),
      builtin: false,
      nodes: draft.nodes.map((node) => ({ ...node, slot: canonicalSlot(node.slot) })),
      gates: gatesForSave(draft.gates),
      smdp,
    });
    setSaving(false);
    if (!result.ok) {
      setMessage({ text: `保存失败：${result.error.message}`, tone: 'err' });
      return;
    }
    if (direct) directWriteWorkflows.add(draft.id);
    else directWriteWorkflows.delete(draft.id);
    setDraft({ ...clone(result.value as EditorDraft), smdp: (result.value as EditorDraft).smdp ?? smdp });
    setDirty(false);
    setLegacyGates([]);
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

  const newPrompting = riskPrompt?.kind === 'new';
  const newGateTarget =
    gateReview !== '' && gateTarget !== '' ? `新建门禁：「${title(gateReview)}」→「${title(gateTarget)}」` : '新建门禁';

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

      {legacyGates.length > 0 && (
        <div className="wfe-legacy" role="alert" data-testid="legacy-exhaustion-notice">
          <Icon icon={TriangleAlert} size="sm" />
          <div className="wfe-legacy-body">
            <strong>已自动迁移 {legacyGates.length} 个审阅门禁的耗尽策略</strong>
            <p>
              {GATE_LEGACY_NOTE}
              {legacyNames.length > 0 && <>涉及：{legacyNames.join('、')}。</>}
              如需轮次用尽后仍放行，请改选「{GATE_EXHAUSTION_LABEL.accept_with_risk}」并完成风险确认。请点击「保存编排」同步本次迁移。
            </p>
          </div>
          <button type="button" className="icon-btn sm" aria-label="关闭迁移提示" onClick={() => setLegacyGates([])}>
            <Icon icon={X} size="xs" />
          </button>
        </div>
      )}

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
            templateId={draft.id}
            focusSection={seatFocus !== null && seatFocus.nodeId === selected.id ? 'seat' : null}
            focusKey={seatFocus?.key ?? 0}
            isolation={draft.isolation}
            onIsolationChange={(isolation) => update((current) => ({ ...current, isolation }))}
            direct={direct}
            onDirectChange={(next) => {
              setDirect(next);
              setDirty(true);
              setConfirmExit(false);
            }}
            smdp={draft.smdp ?? DEFAULT_SMDP}
            onSmdpChange={(smdp) => update((current) => ({ ...current, smdp }))}
            nodes={draft.nodes}
            aliases={aliases}
            projectId={projectId}
            runId={runId}
            card={card}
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

      <div className="wfe-section wfe-gates" role="group" aria-label="审阅门禁">
        <h4 className="wfe-section-title">
          <Icon icon={ShieldCheck} size="xs" />
          审阅门禁
        </h4>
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
              aria-describedby={roundsHintId}
              aria-valuetext={gateRoundsText(gateRounds)}
              min={GATE_ROUNDS_MIN}
              max={GATE_ROUNDS_MAX}
              step={1}
              value={gateRounds}
              onChange={(event) => setGateRounds(parseRounds(event.target.value, gateRounds))}
            />
            {isUnlimitedRounds(gateRounds) && (
              <span className="wfe-gate-chip is-unlimited" data-testid="new-gate-unlimited">
                {GATE_UNLIMITED_TEXT}
              </span>
            )}
          </label>
          <label className="wfe-inline-field">
            <span className="wfe-label">耗尽策略</span>
            <select
              className="wfe-input wfe-gate-policy"
              aria-label="耗尽策略"
              value={newPrompting ? 'accept_with_risk' : gateChoice}
              onChange={(event) => chooseNewExhaustion(event.target.value as GateExhaustionChoice)}
            >
              {GATE_EXHAUSTION_CHOICES.map((choice) => (
                <option key={choice} value={choice}>
                  {GATE_EXHAUSTION_LABEL[choice]}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn-subtle btn-sm"
            disabled={newPrompting}
            title={newPrompting ? '请先完成或取消风险确认' : undefined}
            onClick={addGate}
          >
            添加门禁
          </button>
        </div>
        <p className="wfe-gate-help" id={roundsHintId}>
          最大退回轮数 0–5，填 0 表示不限；轮次用尽后按「耗尽策略」处理，推荐暂停等待人工决定。
        </p>
        {isUnlimitedRounds(gateRounds) && <UnlimitedNote testId="new-gate-cost-note" />}
        {gateChoice === 'accept_with_risk' && !newPrompting && (
          <p className="wfe-gate-risk" data-testid="new-gate-risk-ack">
            <Icon icon={ShieldAlert} size="xs" />
            {riskAckText(gateAck)}
          </p>
        )}
        {newPrompting && (
          <RiskConfirm
            key="risk-new"
            target={newGateTarget}
            unlimited={isUnlimitedRounds(gateRounds)}
            includeBlocking={riskBlocking}
            onIncludeBlocking={setRiskBlocking}
            onCancel={cancelRisk}
            onConfirm={confirmRisk}
          />
        )}
        {reviewNodes.length === 0 && <p className="wfe-empty">需要先添加「交叉审阅」节点才能设置审阅门禁。</p>}
        {draft.gates.length > 0 && (
          <ul className="wfe-list wfe-gate-list" aria-label="门禁列表">
            {draft.gates.map((gate) => {
              const route = `「${title(gate.reviewNodeId)}」退回「${title(gate.targetNodeId)}」`;
              const unlimited = isUnlimitedRounds(gate.maxRounds);
              const prompting = riskPrompt?.kind === 'gate' && riskPrompt.id === gate.id;
              const risky = gate.onExhausted === 'accept_with_risk';
              const acked = gate.riskAck?.acknowledgedByUser === true;
              const shown: GateExhaustionChoice = prompting || risky ? 'accept_with_risk' : 'halt_for_user';
              return (
                <li
                  key={gate.id}
                  className={`wfe-gate-item${unlimited ? ' is-unlimited' : ''}${risky ? ' is-risk' : ''}`}
                  data-gate-item={gate.id}
                  data-exhaustion={gate.onExhausted}
                >
                  <div className="wfe-gate-row">
                    <span className="wfe-gate-route">
                      「{title(gate.reviewNodeId)}」不通过时退回「{title(gate.targetNodeId)}」
                    </span>
                    <div className="wfe-gate-controls">
                      <label className="wfe-inline-field">
                        <span className="wfe-label">轮数</span>
                        <input
                          className="wfe-input wfe-rounds"
                          type="number"
                          aria-label={`${route}的最大轮数`}
                          aria-valuetext={gateRoundsText(gate.maxRounds)}
                          min={GATE_ROUNDS_MIN}
                          max={GATE_ROUNDS_MAX}
                          step={1}
                          value={gate.maxRounds}
                          onChange={(event) => setGateMax(gate.id, event.target.value)}
                        />
                        {unlimited && (
                          <span className="wfe-gate-chip is-unlimited" data-testid="gate-unlimited">
                            {GATE_UNLIMITED_TEXT}
                          </span>
                        )}
                      </label>
                      <select
                        className="wfe-input wfe-gate-policy"
                        aria-label={`${route}的耗尽策略`}
                        value={shown}
                        onChange={(event) => chooseGateExhaustion(gate, event.target.value as GateExhaustionChoice)}
                      >
                        {GATE_EXHAUSTION_CHOICES.map((choice) => (
                          <option key={choice} value={choice}>
                            {GATE_EXHAUSTION_LABEL[choice]}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="icon-btn sm"
                        aria-label={`删除门禁 ${title(gate.reviewNodeId)} → ${title(gate.targetNodeId)}`}
                        onClick={() => removeGate(gate.id)}
                      >
                        <Icon icon={Trash2} size="xs" />
                      </button>
                    </div>
                  </div>
                  {risky && !prompting && (
                    <div className={`wfe-gate-risk${acked ? '' : ' is-unacked'}`} data-testid="gate-risk-ack">
                      <Icon icon={ShieldAlert} size="xs" />
                      <span>{riskAckText(gate.riskAck)}</span>
                      {!acked && (
                        <button
                          type="button"
                          className="btn-subtle btn-sm"
                          onClick={() => openRisk({ kind: 'gate', id: gate.id })}
                        >
                          完成风险确认
                        </button>
                      )}
                    </div>
                  )}
                  {unlimited && <UnlimitedNote testId="gate-cost-note" />}
                  {prompting && (
                    <RiskConfirm
                      key={`risk-${gate.id}`}
                      target={`「${title(gate.reviewNodeId)}」→「${title(gate.targetNodeId)}」`}
                      unlimited={unlimited}
                      includeBlocking={riskBlocking}
                      onIncludeBlocking={setRiskBlocking}
                      onCancel={cancelRisk}
                      onConfirm={confirmRisk}
                    />
                  )}
                </li>
              );
            })}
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
