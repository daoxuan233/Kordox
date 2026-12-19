/**
 * 编排编辑器 · 节点属性侧栏（V1.1 · 开放式自定义编排；只随 WorkflowEditor 按需加载）。
 *
 * 常驻部分只保留节点名称、类型、职责提示词、执行器与设备绑定与坐标；槽位与席位小节属内核能力，仍由本宿主直接渲染
 * （drawer-sections/SlotSeatSection，经 React.lazy 按需加载，不计入拓扑画布分包）。
 *
 * M1-F05 · 'workflow-drawer.section' 插槽：写入与隔离、验证要求、评审多样性（独立性目标）三个小节改由功能模块
 * （isolation / gates / smdp）经插槽注册（各自 React.lazy 加载 drawer-sections 中的原组件，行为不变）；宿主只提供
 * ctx（模板 / 节点只读快照、修改回调与模板级配置）。模块缺席或谓词为假时对应小节不出现。
 * 席位定位：传入 `focusSection = 'seat'`（及每次请求递增的 `focusKey`）时，滚动席位小节锚点入视、聚焦并短暂高亮
 * （与「定位待决策」同一模式：`data-canvas-locate` 限时描边）。
 */

import { Suspense, lazy, useEffect, useMemo, useRef } from 'react';
import { Trash2 } from 'lucide-react';
import { Icon } from '../Icon';
import {
  EFFORTS,
  type AliasView,
  type Effort,
  type IsolationDefaults,
  type NodeBinding,
  type SmdpConfig,
  type WorkflowNode,
  type WorkflowNodeKind,
} from '../../ipc/types';
import { useSlot } from '../../kernel/extensions';
import type { WorkflowDrawerSectionContext } from '../../kernel/slotContexts';
import { useEnabledModules } from '../../state/kernelModules';
import { ErrorBoundary } from '../common/ErrorBoundary';
import type { VerifyCardTarget } from '../drawer-sections/VerifierSection';
import { NODE_KINDS, NODE_KIND_LABEL } from './workflowModel';

const SlotSeatSection = lazy(() => import('../drawer-sections/SlotSeatSection'));

export interface ChoiceOption {
  id: string;
  label: string;
}

/** 可定位的小节（目前只有席位小节）。 */
export type WorkflowDrawerFocusSection = 'seat';

export interface WorkflowNodeDrawerProps {
  node: WorkflowNode;
  drivers: readonly ChoiceOption[];
  devices: readonly ChoiceOption[];
  onChange: (patch: Partial<WorkflowNode>) => void;
  onDelete: () => void;
  /** 所属模板 ID（插槽 ctx；缺省为空串）。 */
  templateId?: string;
  /** 模板级隔离默认值；提供修改回调时执行节点可切换隔离方式。 */
  isolation?: IsolationDefaults | null;
  onIsolationChange?: (next: IsolationDefaults) => void;
  /** 启动时是否不经隔离直接写入工作区（由服务端逐次签发确认）；提供修改回调时可切换。 */
  direct?: boolean;
  onDirectChange?: (next: boolean) => void;
  /** 模板级评审多样性；未提供修改回调时只读显示。 */
  smdp?: SmdpConfig | null;
  onSmdpChange?: (next: SmdpConfig) => void;
  /** 同一模板内的全部节点（用于同厂商同模型系列的即时提示）。 */
  nodes?: readonly WorkflowNode[];
  /** 别名快照中的模型别名（添加席位与模型系列解析）。 */
  aliases?: readonly AliasView[];
  /** 当前活跃项目与运行（验证要求预览）；运行中的任务卡（切换验证要求时提交到服务端）。 */
  projectId?: string | null;
  runId?: string | null;
  card?: VerifyCardTarget | null;
  /** 打开后定位到的小节（M1-F05：顶栏胶囊「更换审查席位」跳转）。 */
  focusSection?: WorkflowDrawerFocusSection | null;
  /** 定位请求序号：同一节点的再次定位请求递增，以便重新滚动 / 聚焦 / 高亮。 */
  focusKey?: number;
}

const EFFORT_LABEL: Readonly<Record<Effort, string>> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
};

const EMPTY_BINDING: NodeBinding = {
  deviceId: null,
  driverId: null,
  modelId: null,
  effort: null,
  allowCrossVendorFallback: false,
  allowUnverifiedModels: false,
  seats: [],
};

const NO_NODES: readonly WorkflowNode[] = [];
const NO_ALIASES: readonly AliasView[] = [];

/** 定位高亮的属性与时长（与 canvasStore「定位待决策」同一描边样式）。 */
const LOCATE_ATTR = 'data-canvas-locate';
const LOCATE_HIGHLIGHT_MS = 2400;

/** 合并绑定补丁；全部为缺省值时返回 null（= 自动匹配）。 */
export function mergeBinding(current: NodeBinding | null, patch: Partial<NodeBinding>): NodeBinding | null {
  const next: NodeBinding = { ...EMPTY_BINDING, ...current, ...patch };
  const empty =
    !next.deviceId &&
    !next.driverId &&
    !next.modelId &&
    !next.effort &&
    !next.allowCrossVendorFallback &&
    !next.allowUnverifiedModels &&
    next.seats.length === 0;
  return empty ? null : next;
}

function isEffort(value: string): value is Effort {
  return (EFFORTS as readonly string[]).includes(value);
}

export function WorkflowNodeDrawer({
  node,
  drivers,
  devices,
  onChange,
  onDelete,
  templateId = '',
  isolation = null,
  onIsolationChange,
  direct = false,
  onDirectChange,
  smdp = null,
  onSmdpChange,
  nodes = NO_NODES,
  aliases = NO_ALIASES,
  projectId = null,
  runId = null,
  card = null,
  focusSection = null,
  focusKey = 0,
}: WorkflowNodeDrawerProps) {
  const binding = node.binding;
  const setBinding = (patch: Partial<NodeBinding>): void => onChange({ binding: mergeBinding(binding, patch) });
  const knownDriver = !binding?.driverId || drivers.some((item) => item.id === binding.driverId);
  const knownDevice = !binding?.deviceId || devices.some((item) => item.id === binding.deviceId);
  const seatRef = useRef<HTMLDivElement>(null);
  const enabledModules = useEnabledModules();

  const ctx = useMemo<WorkflowDrawerSectionContext>(
    () => ({
      projectId: projectId ?? '',
      enabledModules,
      templateId,
      nodeId: node.id,
      node,
      readOnly: false,
      applyPatch: onChange,
      nodes,
      aliases,
      runId,
      card,
      isolation,
      onIsolationChange,
      direct,
      onDirectChange,
      smdpConfig: smdp,
      onSmdpChange,
    }),
    [
      projectId,
      enabledModules,
      templateId,
      node,
      onChange,
      nodes,
      aliases,
      runId,
      card,
      isolation,
      onIsolationChange,
      direct,
      onDirectChange,
      smdp,
      onSmdpChange,
    ],
  );
  const sections = useSlot('workflow-drawer.section', ctx);

  // 席位定位：滚动入视、聚焦锚点并限时描边；同一节点的再次请求（focusKey 递增）重新定位
  useEffect(() => {
    const anchor = seatRef.current;
    if (focusSection !== 'seat' || anchor === null) return undefined;
    if (typeof anchor.scrollIntoView === 'function') anchor.scrollIntoView({ block: 'center' });
    anchor.focus({ preventScroll: true });
    anchor.setAttribute(LOCATE_ATTR, 'seat');
    const timer = setTimeout(() => anchor.removeAttribute(LOCATE_ATTR), LOCATE_HIGHLIGHT_MS);
    // 切换节点 / 新的定位请求 / 卸载：撤下本次高亮（锚点元素随侧栏复用，不能把描边留给下一个节点）
    return () => {
      clearTimeout(timer);
      anchor.removeAttribute(LOCATE_ATTR);
    };
  }, [focusSection, focusKey, node.id]);

  return (
    <aside className="wfe-drawer" aria-label="节点属性" data-node-id={node.id}>
      <h3 className="wfe-drawer-title">节点属性</h3>

      <label className="wfe-field">
        <span className="wfe-label">节点名称</span>
        <input
          className="wfe-input"
          aria-label="节点名称"
          value={node.label}
          maxLength={60}
          onChange={(event) => onChange({ label: event.target.value })}
        />
      </label>

      <label className="wfe-field">
        <span className="wfe-label">节点类型</span>
        <select
          className="wfe-input"
          aria-label="节点类型"
          value={node.kind}
          onChange={(event) => {
            const kind = event.target.value as WorkflowNodeKind;
            // 执行节点默认允许修改代码（默认值，可在写入权限中改回只读）
            onChange(kind === 'execute' ? { kind, writePermission: 'sandbox_write' } : { kind });
          }}
        >
          {NODE_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {NODE_KIND_LABEL[kind]}
            </option>
          ))}
        </select>
      </label>

      <label className="wfe-field">
        <span className="wfe-label">职责提示词</span>
        <textarea
          className="wfe-input wfe-textarea"
          aria-label="职责提示词"
          rows={4}
          value={node.promptTemplate}
          onChange={(event) => onChange({ promptTemplate: event.target.value.replaceAll('\0', '') })}
        />
      </label>

      <div className="wfe-seat-anchor" ref={seatRef} data-section="seat" tabIndex={-1}>
        <Suspense fallback={null}>
          <SlotSeatSection node={node} onChange={onChange} setBinding={setBinding} executables={drivers} devices={devices} aliases={aliases} />
        </Suspense>
      </div>

      <fieldset className="wfe-binding">
        <legend className="wfe-label">执行器与设备</legend>
        <select
          className="wfe-input"
          aria-label="执行器"
          value={binding?.driverId ?? ''}
          onChange={(event) => setBinding({ driverId: event.target.value === '' ? null : event.target.value })}
        >
          <option value="">自动匹配</option>
          {drivers.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
          {!knownDriver && binding?.driverId && <option value={binding.driverId}>{binding.driverId}</option>}
        </select>
        <select
          className="wfe-input"
          aria-label="设备"
          value={binding?.deviceId ?? ''}
          onChange={(event) => setBinding({ deviceId: event.target.value === '' ? null : event.target.value })}
        >
          <option value="">自动匹配</option>
          {devices.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
          {!knownDevice && binding?.deviceId && <option value={binding.deviceId}>{binding.deviceId}</option>}
        </select>
        <input
          className="wfe-input"
          aria-label="模型"
          placeholder="留空使用默认模型"
          value={binding?.modelId ?? ''}
          maxLength={128}
          onChange={(event) => setBinding({ modelId: event.target.value.trim() === '' ? null : event.target.value.trim() })}
        />
        <select
          className="wfe-input"
          aria-label="思考强度"
          value={binding?.effort ?? ''}
          onChange={(event) => setBinding({ effort: isEffort(event.target.value) ? event.target.value : null })}
        >
          <option value="">默认</option>
          {EFFORTS.map((effort) => (
            <option key={effort} value={effort}>
              {EFFORT_LABEL[effort]}
            </option>
          ))}
        </select>
        <label className="wfe-check">
          <input
            type="checkbox"
            checked={binding?.allowCrossVendorFallback ?? false}
            onChange={(event) => setBinding({ allowCrossVendorFallback: event.target.checked })}
          />
          <span>所选工具不可用时允许改用其他厂商的工具</span>
        </label>
      </fieldset>

      {sections.map(({ id, Component }) => (
        <ErrorBoundary key={id} name="节点属性 · 扩展小节">
          <Suspense fallback={null}>
            <Component ctx={ctx} />
          </Suspense>
        </ErrorBoundary>
      ))}

      <div className="wfe-coords">
        <label className="wfe-field">
          <span className="wfe-label">横坐标</span>
          <input
            className="wfe-input"
            type="number"
            aria-label="横坐标"
            value={node.x}
            onChange={(event) => {
              const x = Number(event.target.value);
              if (Number.isFinite(x)) onChange({ x: Math.round(x) });
            }}
          />
        </label>
        <label className="wfe-field">
          <span className="wfe-label">纵坐标</span>
          <input
            className="wfe-input"
            type="number"
            aria-label="纵坐标"
            value={node.y}
            onChange={(event) => {
              const y = Number(event.target.value);
              if (Number.isFinite(y)) onChange({ y: Math.round(y) });
            }}
          />
        </label>
      </div>

      <button type="button" className="btn-subtle btn-sm wf-danger" onClick={onDelete}>
        <Icon icon={Trash2} size="xs" />
        删除节点
      </button>
    </aside>
  );
}
