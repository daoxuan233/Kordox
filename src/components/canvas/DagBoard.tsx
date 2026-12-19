/**
 * 编排 DAG 画板（M2-FE-05 · m2-plan §3.5 · prototype `.dag-board`；V1.1 M0 增加蓝图常态）。
 *
 *   dag-shell（inline-size 容器，宽度不足时 canvas.css 切换为纵向堆叠）
 *   └ dag-viewport（高度 = 676 × 适配缩放；拖拽空白处平移）
 *     └ dag-board（990 × 676 设计坐标，transform: translate + scale 等比缩放）
 *        ├ SESSION DOMAIN / PLANNING PHASE 区域框与区域标签
 *        ├ svg.dag-edges（viewBox 0 0 990 676）：7 条贝塞尔连线，端点 = 端口圆心
 *        ├ 6 个参数舱模块卡（.dag-node，四向 .port 圆环）
 *        └ R1 / R2 门禁胶囊（role=switch，位于连线中点）；R3 开关在护栏模块内
 *
 * 三种模式（`mode`）：
 *   - blueprint（`run` 为 null）：没有任何编排运行时的常态蓝图——参数舱 = aliases.roles.*.default 叠加 routePins，
 *     状态胶囊取自侧栏 CLI 胶囊（就绪 / 读取中），连线短路态与门禁开关都按当前审查配置；可点击角色卡打开节点抽屉。
 *   - live：实时跟随，步骤 = run.steps，只有此时才播放活跃边流光（.active-flow）；
 *   - replay：回放静态帧（步骤 = 当前帧），只做静态高亮。
 * - 有 run 时连线的短路态按所展示 run 的启动快照（run.review，Q-M2-03）；门禁开关读写 useReviewStore（下次编排生效，
 *   与快照不同时开关上标注「下次生效」）。总闸关闭时点击分项门禁会先打开总闸再启用该门。
 * - 带风险通过（M0-F03 · F03 R1 m7）：实时跟随时派发模块的摘要取 canvasModel.taskCardDigest；任一任务卡
 *   riskFlags 非空，模块卡头同步渲染与任务卡 / 决策卡同款的「带风险通过」徽标（chat/RiskPassBadge 轻量模块，
 *   既有 `.pill-badge.warn.risk-pass-badge` 样式，悬停列出风险条目）。
 * - SVG 不带任何 fill / stroke 属性，颜色全部来自 canvas.css 的 CSS 变量（FA-01）。
 */

import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { SlidersHorizontal, TriangleAlert } from 'lucide-react';
import { Icon } from '../Icon';
import {
  defaultRoutePins,
  type AliasSnapshot,
  type OrchestrationRunView,
  type ReviewConfig,
  type Role,
  type RouteMode,
  type RoutePins,
  type StepView,
} from '../../ipc/types';
import type { CliPill } from '../../state/cliStatus';
import { useReviewStore } from '../../state/review';
// M1-F05（M0·F07 R1 m5）：徽标从轻量独立模块引用，不再经 TaskFlowCard 把沙箱预览 / 合入依赖带入画布 chunk
import { RiskPassBadge } from '../chat/RiskPassBadge';
import {
  CANVAS_NODE_ORDER,
  DAG_ZONES,
  EDGE_SPECS,
  LINKED_PORTS,
  NODE_SPECS,
  PORT_SIDES,
  ROLE_DOT,
  RUN_STATE_LABEL,
  RUN_STATE_TONE,
  STEP_STATE_TONE,
  VIEWBOX,
  badgeClass,
  bayFromDefaults,
  bayFromRun,
  boardTransform,
  buildEdgeViews,
  dotClass,
  edgeClassName,
  gateEffective,
  gatePillText,
  gateTogglePatch,
  nodeRuntime,
  pendingDecision,
  r3Progress,
  r3SwitchText,
  stepText,
  taskCardDigest,
  toneOfPill,
  type CanvasNodeId,
  type CanvasNodeSpec,
  type CanvasTone,
  type EdgeId,
  type EdgeView,
  type NodeRuntime,
  type R3Progress,
  type Rect,
  type ReviewGateKey,
  type RoleBay,
} from './canvasModel';
import { useCanvasStore } from './canvasStore';
import { ParamBay } from './ParamBay';

function rectStyle(rect: Rect) {
  return { left: rect.x, top: rect.y, width: rect.w, height: rect.h };
}

/** 每条边两端的端口（`node:side`），活跃边的端口加 is-live。 */
const EDGE_PORTS: ReadonlyMap<EdgeId, readonly string[]> = new Map<EdgeId, readonly string[]>(
  EDGE_SPECS.map((spec): [EdgeId, readonly string[]] => [
    spec.id,
    [`${spec.from.node}:${spec.from.side}`, `${spec.to.node}:${spec.to.side}`],
  ]),
);

const NO_STEPS: readonly StepView[] = [];

/* ───────────────────────── 模块卡 ───────────────────────── */

export interface NodePill {
  text: string;
  tone: CanvasTone;
  stepId: string | null;
  title?: string;
}

interface DagNodeProps {
  spec: CanvasNodeSpec;
  pill: NodePill;
  running: boolean;
  dimmed?: boolean;
  selected?: boolean;
  livePorts: ReadonlySet<string>;
  bay?: RoleBay | null;
  desc?: string | null;
  /** 带风险通过的风险标记（非空时卡头显示「带风险通过」徽标，M0-F03 · F03 R1 m7）。 */
  riskFlags?: readonly string[];
  onConfigure?: (role: Role) => void;
  children?: ReactNode;
}

const NO_RISK_FLAGS: readonly string[] = [];

function DagNode({
  spec,
  pill,
  running,
  dimmed,
  selected,
  livePorts,
  bay,
  desc,
  riskFlags = NO_RISK_FLAGS,
  onConfigure,
  children,
}: DagNodeProps) {
  const titleId = useId();
  const role = spec.role;
  let configure: (() => void) | null = null;
  if (role !== null && onConfigure) {
    const target = role;
    const open = onConfigure;
    configure = () => open(target);
  }
  const classes = ['dag-node', `node-${spec.id}`];
  if (running) classes.push('running');
  if (dimmed) classes.push('dimmed');
  if (selected) classes.push('selected');
  if (configure) classes.push('is-configurable');
  const riskPass = riskFlags.length > 0;
  if (riskPass) classes.push('has-risk');
  return (
    <article
      className={classes.join(' ')}
      data-node={spec.id}
      data-running={running ? 'true' : 'false'}
      data-risk-pass={riskPass ? 'true' : undefined}
      style={rectStyle(spec.rect)}
      aria-labelledby={titleId}
      onClick={
        configure
          ? (event) => {
              // 卡片内的按钮自行处理（配置按钮 / R3 开关），其余区域点击 = 打开节点抽屉（鼠标便捷入口）
              if (event.target instanceof Element && event.target.closest('button')) return;
              configure?.();
            }
          : undefined
      }
    >
      {PORT_SIDES.map((side) => {
        const key = `${spec.id}:${side}`;
        const portClasses = ['port', side];
        if (LINKED_PORTS.has(key)) portClasses.push('is-linked');
        if (livePorts.has(key)) portClasses.push('is-live');
        return <span key={side} className={portClasses.join(' ')} aria-hidden="true" />;
      })}
      <div className="node-strip">
        <span className="node-mod-id">
          <span
            className={role !== null ? `dot ${ROLE_DOT[role]}` : dotClass(spec.id === 'guard' ? 'warn' : 'idle')}
            aria-hidden="true"
          />
          {spec.modId}
        </span>
        <span className="node-strip-end">
          <RiskPassBadge flags={riskFlags} />
          <span
            className={badgeClass(pill.tone)}
            data-node-state={spec.id}
            data-step-id={pill.stepId ?? undefined}
            title={pill.title}
          >
            {pill.text}
          </span>
          {configure && (
            <button
              type="button"
              className="icon-btn sm dn-config"
              aria-label={`配置 ${spec.title} 参数`}
              title="在右侧抽屉中选择这个角色使用的模型、思考强度与设备，并锁定"
              onClick={configure}
            >
              <Icon icon={SlidersHorizontal} size="xs" />
            </button>
          )}
        </span>
      </div>
      <div className="node-body">
        <div className="dn-head">
          <h3 id={titleId} className="dn-title">
            {spec.title}
          </h3>
          {bay && (
            <span className="dn-sub-node" data-field="location" title={bay.location ?? undefined}>
              {bay.location ?? (bay.status === 'loading' ? '读取中…' : '未记录')}
            </span>
          )}
        </div>
        {desc && <p className="dn-desc">{desc}</p>}
        {bay && <ParamBay bay={bay} />}
        {bay?.adjustment && (
          <p className="dn-adjust" data-field="adjustment" title={bay.adjustment}>
            <Icon icon={TriangleAlert} size="xs" />
            <span>{bay.adjustment}</span>
          </p>
        )}
        {children}
      </div>
    </article>
  );
}

/* ───────────────────────── 门禁开关 ───────────────────────── */

interface GateSwitchProps {
  gate: ReviewGateKey;
  review: ReviewConfig;
  /** 该门在所展示 run 启动快照中的生效值（与开关不同时标注「下次生效」；蓝图模式 = 当前值）。 */
  snapshotOn: boolean;
  className: string;
  text: string;
  style?: { left: number; top: number };
}

function GateSwitch({ gate, review, snapshotOn, className, text, style }: GateSwitchProps) {
  const setReview = useReviewStore((state) => state.setReview);
  const on = gateEffective(review, gate);
  const pendingNext = on !== snapshotOn;
  const title = !review.master
    ? '审查总开关已关闭：点击会先打开总开关，再开启这项审查（与输入框的高级参数同步）'
    : `点击${on ? '关闭' : '开启'}这项审查（与输入框的高级参数同步；下次编排协作时生效）`;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      className={className}
      data-gate={gate}
      data-checked={on}
      data-master={review.master}
      title={title}
      style={style}
      onClick={(event) => {
        event.stopPropagation();
        setReview(gateTogglePatch(useReviewStore.getState().review, gate));
      }}
    >
      <span className={on ? `dot ${gate === 'r3' ? 'claude' : 'gemini'}` : 'dot idle'} aria-hidden="true" />
      <span className="gate-text">{text}</span>
      {pendingNext && <span className="gate-next">下次生效</span>}
    </button>
  );
}

/* ───────────────────────── 连线层 ───────────────────────── */

const SANITIZE_ID = /[^A-Za-z0-9_-]/g;

function EdgeLayer({ edges, markerId }: { edges: readonly EdgeView[]; markerId: string }) {
  return (
    <svg className="dag-edges" viewBox={VIEWBOX} aria-hidden="true" focusable="false">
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
      {edges.map((edge) => (
        <path
          key={edge.id}
          className={edgeClassName(edge)}
          d={edge.d}
          data-edge={edge.id}
          data-gate-off={edge.gateOff ? 'true' : undefined}
          markerEnd={edge.arrow ? `url(#${markerId})` : undefined}
        />
      ))}
    </svg>
  );
}

const MemoEdgeLayer = memo(EdgeLayer);

/* ───────────────────────── 画板 ───────────────────────── */

export type DagBoardMode = 'blueprint' | 'live' | 'replay';

export interface DagBoardProps {
  /** 缺省：有 run 时为 live，没有 run 时为 blueprint。 */
  mode?: DagBoardMode;
  /** 所展示的编排运行；null / 缺省 = 蓝图常态。 */
  run?: OrchestrationRunView | null;
  /** live = run.steps；replay = 当前帧的步骤；blueprint 忽略。 */
  steps?: readonly StepView[];
  snapshot: AliasSnapshot | null;
  selectedRole: Role | null;
  onConfigure: (role: Role) => void;
  /** 蓝图：别名快照读取中（参数舱显示「读取中…」）。 */
  aliasesLoading?: boolean;
  /** 蓝图：当前路由偏好（参数舱 = roles.*.default 叠加 routePins）。 */
  routeMode?: RouteMode;
  routePins?: RoutePins;
  /** 蓝图：侧栏 CLI 胶囊（模块卡状态胶囊同源）。 */
  pills?: readonly CliPill[];
}

/** 蓝图模式的模块卡状态胶囊：角色卡取自侧栏 CLI 胶囊，护栏显示审查上限，派发卡等待签发。 */
function blueprintPill(id: CanvasNodeId, pills: readonly CliPill[], r3: R3Progress): NodePill {
  if (id === 'guard') {
    return r3.on
      ? { text: `上限 ${r3.limit} 轮`, tone: 'idle', stepId: null, title: '交付审查已开启' }
      : { text: '已短路', tone: 'idle', stepId: null, title: '交付审查已关闭' };
  }
  if (id === 'assign') return { text: '等待签发', tone: 'idle', stepId: null };
  const pillId = NODE_SPECS[id].pill;
  const pill = pillId ? pills.find((item) => item.id === pillId) : undefined;
  if (!pill) return { text: '读取中…', tone: 'idle', stepId: null };
  return { text: pill.stateLabel, tone: toneOfPill(pill.tone), stepId: null, title: `${pill.label} · ${pill.detail}` };
}

export function DagBoard({
  mode,
  run = null,
  steps,
  snapshot,
  selectedRole,
  onConfigure,
  aliasesLoading = false,
  routeMode = 'auto',
  routePins,
  pills = [],
}: DagBoardProps) {
  const review = useReviewStore((state) => state.review);
  const viewport = useCanvasStore((state) => state.viewport);
  const panBy = useCanvasStore((state) => state.panBy);
  const markerId = `dag-ah-${useId().replace(SANITIZE_ID, '')}`;
  const shellRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const [width, setWidth] = useState(0);

  const shownRun = mode === 'blueprint' ? null : run;
  const effectiveMode: DagBoardMode = shownRun === null ? 'blueprint' : (mode ?? 'live');
  const blueprint = effectiveMode === 'blueprint';
  const live = effectiveMode === 'live';
  const shownSteps = shownRun === null ? NO_STEPS : (steps ?? shownRun.steps);
  // 连线短路态：有 run 时按启动快照；蓝图按当前审查配置
  const edgeReview = shownRun === null ? review : shownRun.review;
  const pins = routePins ?? defaultRoutePins();

  // 适配缩放：按画板容器宽度等比缩放（jsdom 等无布局环境宽度为 0 → 按 1:1）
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

  const edges = useMemo(() => buildEdgeViews(shownSteps, edgeReview, live), [shownSteps, edgeReview, live]);
  const livePorts = useMemo(() => {
    const set = new Set<string>();
    for (const edge of edges) {
      if (!edge.running) continue;
      for (const key of EDGE_PORTS.get(edge.id) ?? []) set.add(key);
    }
    return set;
  }, [edges]);

  const runtimes = useMemo(() => {
    const map = new Map<CanvasNodeId, NodeRuntime>();
    for (const id of CANVAS_NODE_ORDER) map.set(id, nodeRuntime(id, shownSteps));
    return map;
  }, [shownSteps]);

  const pending = live && shownRun ? pendingDecision(shownRun) : null;
  // 派发模块：实时跟随时显示任务卡摘要与「带风险通过」状态（只读 run.taskCards）
  const cardDigest = live && shownRun ? taskCardDigest(shownRun) : null;
  const r3: R3Progress = shownRun
    ? r3Progress(shownRun, shownSteps)
    : { on: gateEffective(review, 'r3'), round: 0, limit: review.r3Limit };
  const transform = boardTransform(width, viewport);
  const r1Edge = edges.find((edge) => edge.id === 'r1');
  const r2Edge = edges.find((edge) => edge.id === 'r2');

  const pillFor = (id: CanvasNodeId): NodePill => {
    if (shownRun === null) return blueprintPill(id, pills, r3);
    const runtime = runtimes.get(id);
    const latest = runtime?.latest ?? null;
    const running = runtime?.running ?? false;
    if (id === 'controller') {
      if (pending) return { text: '待决策', tone: 'warn', stepId: latest?.id ?? null, title: pending.title };
      if (latest && running) return { text: stepText(latest), tone: 'run', stepId: latest.id };
      if (live) {
        const tone = RUN_STATE_TONE[shownRun.state];
        return { text: RUN_STATE_LABEL[shownRun.state], tone: tone === 'run' ? 'sig' : tone, stepId: latest?.id ?? null };
      }
      return latest
        ? { text: stepText(latest), tone: STEP_STATE_TONE[latest.state], stepId: latest.id }
        : { text: '单出口待命', tone: 'idle', stepId: null };
    }
    if (id === 'guard') {
      if (!r3.on) return { text: '已短路', tone: 'idle', stepId: latest?.id ?? null };
      const tone: CanvasTone = running ? 'run' : pending?.kind === 'r3_fuse' ? 'warn' : r3.round > 0 ? 'ok' : 'idle';
      return {
        text: `${r3.round} / ${r3.limit} 轮`,
        tone,
        stepId: latest?.id ?? null,
        title: latest ? stepText(latest) : undefined,
      };
    }
    if (latest) return { text: stepText(latest), tone: STEP_STATE_TONE[latest.state], stepId: latest.id };
    return { text: id === 'assign' ? '等待签发' : '本次未派发', tone: 'idle', stepId: null };
  };

  const bayFor = (role: Role): RoleBay =>
    shownRun === null
      ? bayFromDefaults(snapshot, aliasesLoading, role, routeMode, pins)
      : bayFromRun(shownRun, role, snapshot);

  // 蓝图：别名快照就绪后才提供「配置」入口（未就绪时只读，不以回落值冒充配置）
  const configureHandler = blueprint && snapshot === null ? undefined : onConfigure;

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest('button, a, input, select, textarea, .dag-node')) return;
    dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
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

  const r3On = gateEffective(review, 'r3');
  const r1On = gateEffective(review, 'r1');
  const r2On = gateEffective(review, 'r2');

  return (
    <div className="dag-shell" ref={shellRef}>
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
          className="dag-board"
          role="group"
          aria-label="编排拓扑 · 6 个参数舱模块"
          data-live={live ? 'true' : 'false'}
          data-mode={effectiveMode}
          style={{ transform: `translate(${transform.tx}px, ${transform.ty}px) scale(${transform.scale})` }}
        >
          {DAG_ZONES.map((zone) => (
            <div key={zone.id} className={`dag-zone zone-${zone.id}`} style={rectStyle(zone.rect)} aria-hidden="true" />
          ))}
          {DAG_ZONES.map((zone) => (
            <span
              key={`${zone.id}-tag`}
              className={`dag-zone-tag tag-${zone.id}`}
              style={{ left: zone.tag.x, top: zone.tag.y }}
            >
              {zone.label}
            </span>
          ))}

          <MemoEdgeLayer edges={edges} markerId={markerId} />

          {CANVAS_NODE_ORDER.map((id) => {
            const spec = NODE_SPECS[id];
            const running = runtimes.get(id)?.running ?? false;
            if (id === 'guard') {
              return (
                <DagNode
                  key={id}
                  spec={spec}
                  pill={pillFor(id)}
                  running={running}
                  dimmed={!r3.on}
                  livePorts={livePorts}
                  desc={spec.desc}
                >
                  <GateSwitch
                    gate="r3"
                    review={review}
                    snapshotOn={r3.on}
                    className={`gate-r3 btn-subtle ${r3On ? 'is-on' : 'is-off'}`}
                    text={r3SwitchText(r3On, review.r3Limit)}
                  />
                </DagNode>
              );
            }
            if (id === 'assign') {
              return (
                <DagNode
                  key={id}
                  spec={spec}
                  pill={pillFor(id)}
                  running={running}
                  livePorts={livePorts}
                  desc={cardDigest ? cardDigest.text : spec.desc}
                  riskFlags={cardDigest?.riskFlags}
                />
              );
            }
            const role = spec.role;
            return (
              <DagNode
                key={id}
                spec={spec}
                pill={pillFor(id)}
                running={running}
                selected={role !== null && role === selectedRole}
                livePorts={livePorts}
                bay={role !== null ? bayFor(role) : null}
                onConfigure={configureHandler}
              />
            );
          })}

          {r1Edge && (
            <GateSwitch
              gate="r1"
              review={review}
              snapshotOn={gateEffective(edgeReview, 'r1')}
              className={`gate-pill ${r1On ? 'on' : 'd4-keep'}`}
              text={gatePillText('r1', r1On)}
              style={{ left: r1Edge.mid.x, top: r1Edge.mid.y }}
            />
          )}
          {r2Edge && (
            <GateSwitch
              gate="r2"
              review={review}
              snapshotOn={gateEffective(edgeReview, 'r2')}
              className={`gate-pill ${r2On ? 'on' : 'off'}`}
              text={gatePillText('r2', r2On)}
              style={{ left: r2Edge.mid.x, top: r2Edge.mid.y }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
