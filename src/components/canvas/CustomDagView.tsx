/**
 * 自定义编排拓扑（V1.1 · 开放式自定义编排；画布懒加载 chunk 内）。
 *
 * 当激活模板不是内置官方流程（或所展示 run 携带自定义 workflowTemplate）时替代 6 节点 DagBoard：
 *   - 节点按模板 (x, y) 排布并按容器宽度等比缩放（坐标重叠时按依赖层级自动排布），四向端口；
 *   - 连线为带方向箭头的贝塞尔曲线，带条件的连线（审阅通过后 / 退回重做时 / 存在分歧时）标注条件；
 *   - 审阅门禁显示「退回 目标 · 最多 N 轮」/「退回 目标 · 不限轮」徽章（实时 / 回放显示「r / N 轮」或「已第 r 轮 / 不限」），
 *     并标注运行时实际生效的耗尽策略（耗尽暂停 / 带风险放行）：旧值 continue 与未完成风险确认的带风险放行
 *     与后端一致按暂停处理，不再把非暂停策略一律视为自动放行（M0-F03）；
 *   - 不限轮（`maxRounds = 0`，F03 R1 m1）：该门禁所在的审阅节点卡头显示「不限轮数」警示徽标（悬停 / 无障碍描述给出
 *     调用成本与人工监督提醒），画板上方另有一条常驻提示列出这些节点（蓝图 / 实时 / 回放均显示）；
 *   - 蓝图：节点显示执行器绑定（未绑定 = 自动匹配）、逻辑槽位（悬停说明弹性复用）与沙箱读写护栏；
 *     模板仍含已废弃的 continue 策略时，画板上方提示迁移；
 *   - 实时 / 回放：按 step.workflowNodeId 点亮节点状态胶囊；只有实时跟随且在跑时连线带 .active-flow。
 * SVG 不带任何 fill / stroke 属性，颜色全部来自 canvas.css 的 CSS 变量（FA-01）。
 */

import { useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { ShieldCheck, TriangleAlert } from 'lucide-react';
import { Icon } from '../Icon';
import type { StepView, WorkflowTemplateSpec } from '../../ipc/types';
import { badgeClass, clampZoom, FIT_MAX, FIT_MIN, STEP_STATE_LABEL, STEP_STATE_TONE, type ViewportState } from './canvasModel';
import { useCanvasStore } from './canvasStore';
import {
  EDGE_CONDITION_LABEL,
  GATE_EXHAUSTION_TAG,
  GATE_UNLIMITED_NOTE,
  NODE_KIND_LABEL,
  SANDBOX_GUARD_NOTE,
  SLOT_REUSE_HINT,
  bindingSummary,
  conditionOf,
  customNodePill,
  customNodeRuntime,
  edgeGeometry,
  effectiveExhaustion,
  gateAtLimit,
  gateBadgeText,
  gateHint,
  gateRound,
  isUnlimitedRounds,
  layoutCustom,
  legacyExhaustionGates,
  nodeTitle,
  slotLabel,
  type CustomNodeRuntime,
} from './workflowModel';

export type CustomDagMode = 'blueprint' | 'live' | 'replay';

export interface CustomDagViewProps {
  template: WorkflowTemplateSpec;
  mode: CustomDagMode;
  /** live = run.steps；replay = 当前帧；blueprint 忽略。 */
  steps?: readonly StepView[];
  /** 自定义 CLI 的显示名（driverId → 名称）。 */
  driverNames?: ReadonlyMap<string, string>;
}

const NO_STEPS: readonly StepView[] = [];
const SANITIZE_ID = /[^A-Za-z0-9_-]/g;

/** 不限轮门禁（maxRounds = 0，F03 R1 m1）的完整提醒：画板上方提示的标题、节点徽标的悬停与无障碍描述。 */
export const UNLIMITED_ROUNDS_BADGE = '不限轮数 · 注意调用成本 / 需人工监督';
const UNLIMITED_ROUNDS_TITLE = `${UNLIMITED_ROUNDS_BADGE}：${GATE_UNLIMITED_NOTE}`;
/**
 * 节点卡头徽标的可见文案（节点卡仅 208 宽）：卡头没有其他徽标时用短句；已有状态胶囊或沙箱徽标时只留「不限」，
 * 完整提醒见悬停、无障碍描述与画板上方的常驻提示。
 */
const UNLIMITED_CARD_TEXT = '不限轮 · 注意成本';
const UNLIMITED_CARD_TEXT_COMPACT = '不限';

interface Transform {
  scale: number;
  tx: number;
  ty: number;
  height: number;
}

/** 与 canvasModel.boardTransform 相同的适配缩放（设计尺寸由模板决定）。 */
export function customTransform(width: number, viewport: ViewportState, boardW: number, boardH: number): Transform {
  const fit = width > 0 ? Math.min(FIT_MAX, Math.max(FIT_MIN, width / boardW)) : 1;
  const scale = fit * clampZoom(viewport.zoom);
  const viewW = width > 0 ? width : boardW * fit;
  const viewH = boardH * fit;
  return {
    scale: Math.round(scale * 1000) / 1000,
    tx: Math.round((viewW - boardW * scale) / 2 + viewport.x),
    ty: Math.round((viewH - boardH * scale) / 2 + viewport.y),
    height: Math.round(viewH),
  };
}

export function CustomDagView({ template, mode, steps, driverNames }: CustomDagViewProps) {
  const viewport = useCanvasStore((state) => state.viewport);
  const panBy = useCanvasStore((state) => state.panBy);
  const markerId = `cdag-ah-${useId().replace(SANITIZE_ID, '')}`;
  const shellRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const [width, setWidth] = useState(0);
  const blueprint = mode === 'blueprint';
  const live = mode === 'live';
  const shownSteps = blueprint ? NO_STEPS : (steps ?? NO_STEPS);

  useLayoutEffect(() => {
    const el = shellRef.current;
    if (!el) return undefined;
    const measure = (): void => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const layout = useMemo(() => layoutCustom(template), [template]);
  const runtimes = useMemo(() => {
    const map = new Map<string, CustomNodeRuntime>();
    for (const node of template.nodes) map.set(node.id, customNodeRuntime(node.id, shownSteps));
    return map;
  }, [template, shownSteps]);
  const titles = useMemo(() => new Map(template.nodes.map((node): [string, string] => [node.id, nodeTitle(node)])), [template]);
  const legacyGates = useMemo(() => legacyExhaustionGates(template), [template]);
  // 不限轮门禁所在的审阅节点（按模板节点顺序，去重）
  const unlimitedNodes = useMemo(() => {
    const ids = new Set(template.gates.filter((gate) => isUnlimitedRounds(gate.maxRounds)).map((gate) => gate.reviewNodeId));
    return template.nodes.filter((node) => ids.has(node.id)).map((node) => node.id);
  }, [template]);

  const edges = useMemo(
    () =>
      template.edges.flatMap((edge) => {
        const from = layout.boxes.get(edge.from);
        const to = layout.boxes.get(edge.to);
        if (!from || !to) return [];
        const geometry = edgeGeometry(from, to);
        const condition = conditionOf(edge);
        const target = runtimes.get(edge.to);
        const source = runtimes.get(edge.from);
        const running = !blueprint && (target?.running ?? false) && (source?.latest?.state === 'done');
        const done = !blueprint && !running && (target?.steps.some((step) => step.state === 'done') ?? false);
        const classes = ['edge-path', 'cdag-edge', `cond-${condition}`];
        if (geometry.back || condition === 'on_reject' || condition === 'on_dispute') classes.push('dashed');
        if (done) classes.push('is-done');
        if (running) classes.push('is-active');
        if (running && live) classes.push('active-flow');
        return [{ edge, condition, geometry, running, className: classes.join(' ') }];
      }),
    [template.edges, layout, runtimes, blueprint, live],
  );

  const livePorts = new Set<string>();
  for (const item of edges) {
    if (!item.running) continue;
    livePorts.add(item.edge.from);
    livePorts.add(item.edge.to);
  }

  const transform = customTransform(width, viewport, layout.width, layout.height);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest('button, a, input, select, textarea, .dag-node')) return;
    dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    if (typeof event.currentTarget.setPointerCapture === 'function') event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    panBy(event.clientX - drag.x, event.clientY - drag.y);
    drag.x = event.clientX;
    drag.y = event.clientY;
  };
  const endDrag = (): void => {
    dragRef.current = null;
  };

  return (
    <div className="dag-shell cdag-shell" ref={shellRef}>
      {blueprint && legacyGates.length > 0 && (
        <p className="cdag-legacy" role="note" data-testid="cdag-legacy-note">
          <Icon icon={TriangleAlert} size="xs" />
          <span>
            该流程有 {legacyGates.length} 个审阅门禁使用已废弃的「耗尽后按当前结果继续」策略：运行时一律按「耗尽后暂停等待人工」处理；
            进入「编辑流程」后会自动迁移，保存即可同步。
          </span>
        </p>
      )}
      {unlimitedNodes.length > 0 && (
        <p className="cdag-legacy cdag-unlimited-note" role="note" data-testid="cdag-unlimited-note">
          <Icon icon={TriangleAlert} size="xs" />
          <span>
            <strong>{UNLIMITED_ROUNDS_BADGE}</strong>：{unlimitedNodes.map((id) => titles.get(id) ?? id).join('、')}
            的审阅门禁不限退回轮数。{GATE_UNLIMITED_NOTE}
          </span>
        </p>
      )}
      <div
        className="dag-viewport"
        style={{ height: transform.height }}
        data-scale={transform.scale}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <div
          className="dag-board cdag-board"
          role="group"
          aria-label={`自定义编排拓扑 · ${template.nodes.length} 个节点`}
          data-mode={mode}
          data-live={live ? 'true' : 'false'}
          data-workflow-id={template.id}
          style={{
            width: layout.width,
            height: layout.height,
            transform: `translate(${transform.tx}px, ${transform.ty}px) scale(${transform.scale})`,
          }}
        >
          <svg className="dag-edges" viewBox={`0 0 ${layout.width} ${layout.height}`} aria-hidden="true" focusable="false">
            <defs>
              <marker
                id={markerId}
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
            {edges.map((item) => (
              <path
                key={item.edge.id}
                className={item.className}
                d={item.geometry.d}
                data-edge={item.edge.id}
                data-condition={item.condition}
                markerEnd={`url(#${markerId})`}
              />
            ))}
          </svg>

          {edges
            .filter((item) => item.condition !== 'always' || item.edge.label)
            .map((item) => (
              <span
                key={`${item.edge.id}-label`}
                className={`cdag-edge-label cond-${item.condition}`}
                data-edge-label={item.edge.id}
                style={{ left: item.geometry.mid.x, top: item.geometry.mid.y }}
              >
                {item.edge.label || EDGE_CONDITION_LABEL[item.condition]}
              </span>
            ))}

          {template.nodes.map((node) => {
            const box = layout.boxes.get(node.id);
            if (!box) return null;
            const runtime = runtimes.get(node.id) ?? null;
            const running = runtime?.running ?? false;
            const pill = blueprint ? null : customNodePill(runtime, STEP_STATE_LABEL, STEP_STATE_TONE);
            const slot = slotLabel(node.slot);
            const sandbox = node.writePermission === 'sandbox_write';
            const unlimited = unlimitedNodes.includes(node.id);
            const classes = ['dag-node', 'cdag-node', `kind-${node.kind}`];
            if (running) classes.push('running');
            if (sandbox) classes.push('is-sandbox');
            const stripBadge = pill ? (
              <span className={badgeClass(pill.tone)} data-node-state={node.id} data-step-id={pill.stepId ?? undefined}>
                {pill.text}
              </span>
            ) : sandbox ? (
              <span className="pill-badge warn cdag-guard" title={SANDBOX_GUARD_NOTE} data-guard={node.id}>
                <Icon icon={ShieldCheck} size="xs" />
                沙箱读写
              </span>
            ) : null;
            return (
              <article
                key={node.id}
                className={classes.join(' ')}
                data-node={node.id}
                data-running={running ? 'true' : 'false'}
                data-unlimited-rounds={unlimited ? 'true' : undefined}
                style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
                aria-label={titles.get(node.id)}
              >
                {(['top', 'right', 'bottom', 'left'] as const).map((side) => (
                  <span
                    key={side}
                    className={`port ${side} is-linked${livePorts.has(node.id) ? ' is-live' : ''}`}
                    aria-hidden="true"
                  />
                ))}
                <div className="node-strip">
                  <span className="node-mod-id">
                    <span className={running ? 'dot run' : 'dot idle'} aria-hidden="true" />
                    {NODE_KIND_LABEL[node.kind]}
                  </span>
                  {unlimited ? (
                    <span className="node-strip-end">
                      <span
                        className="pill-badge warn cdag-unlimited"
                        role="note"
                        data-unlimited={node.id}
                        title={UNLIMITED_ROUNDS_TITLE}
                        aria-label={UNLIMITED_ROUNDS_TITLE}
                      >
                        <Icon icon={TriangleAlert} size="xs" />
                        {stripBadge ? UNLIMITED_CARD_TEXT_COMPACT : UNLIMITED_CARD_TEXT}
                      </span>
                      {stripBadge}
                    </span>
                  ) : (
                    stripBadge
                  )}
                </div>
                <div className="node-body">
                  <h3 className="dn-title">{titles.get(node.id)}</h3>
                  <p className="cdag-binding" data-binding={node.id} title={bindingSummary(node, driverNames)}>
                    {bindingSummary(node, driverNames)}
                  </p>
                  {slot && (
                    <span className="cdag-slot" data-slot={node.id} title={SLOT_REUSE_HINT}>
                      槽位：{slot}
                    </span>
                  )}
                </div>
              </article>
            );
          })}

          {template.gates.map((gate, index) => {
            const box = layout.boxes.get(gate.reviewNodeId);
            if (!box) return null;
            // 同一审阅节点的多个门禁纵向错开
            const stack = template.gates.slice(0, index).filter((item) => item.reviewNodeId === gate.reviewNodeId).length;
            const round = blueprint ? null : gateRound(gate, shownSteps);
            const target = titles.get(gate.targetNodeId) ?? gate.targetNodeId;
            const text = gateBadgeText(gate, target, round);
            const policy = effectiveExhaustion(gate);
            const hint = gateHint(gate);
            const classes = ['cdag-gate', `policy-${policy}`];
            if (gateAtLimit(gate, round)) classes.push('is-limit');
            if (isUnlimitedRounds(gate.maxRounds)) classes.push('is-unlimited');
            if (gate.onExhausted === 'continue') classes.push('is-legacy');
            return (
              <span
                key={gate.id}
                className={classes.join(' ')}
                data-gate-id={gate.id}
                data-exhaustion={policy}
                data-max-rounds={gate.maxRounds}
                role="note"
                aria-label={`审阅门禁：${text} · ${GATE_EXHAUSTION_TAG[policy]}。${hint}`}
                title={hint}
                style={{ left: box.x + box.w + 10, top: box.y + 8 + stack * 26 }}
              >
                <span className="cdag-gate-text" data-gate-text={gate.id}>
                  {text}
                </span>
                <span className="cdag-gate-policy" data-gate-policy={gate.id}>
                  {GATE_EXHAUSTION_TAG[policy]}
                </span>
              </span>
            );
          })}
        </div>
      </div>
    </div>
  );
}
