/**
 * TopologyCanvas · 编排画布（M2-FE-05 · m2-plan §3.5 / §5.4；V1.1 M0：画布正名与蓝图常态化；
 * V1.1 · 开放式自定义编排：模板工具栏、自定义拓扑与可视化编辑）。
 *
 * 独立懒加载 chunk（样式 ../../styles/canvas.css 由本文件自行引入，不进入入口包，FA-13）。形态：
 *
 * 1. 蓝图（当前会话没有任何编排 run）：选中官方协作流程时为 `<DagBoard mode="blueprint" run={null}>`——6 个模块卡
 *    展示默认角色绑定（aliases.roles.*.default 叠加 routePins）与 R1 / R2 / R3 审查开关；选中自定义流程时为
 *    `<CustomDagView mode="blueprint">`（节点绑定、逻辑槽位、审阅门禁）。底部为快速开始提示与「返回对话工作台」
 *    「打开设备与模型」入口（`data-scene="canvas-idle"` 插画挂载位）。
 * 2. 运行（有 run）：实时（live）或回放（replay）DAG + 底部悬浮控制岛（FloatDock）。run 携带自定义 workflowTemplate
 *    时按 step.workflowNodeId 点亮自定义拓扑，否则沿用 6 节点画板。展示的 run = 当前会话最近一个活跃 run，没有活跃
 *    run 时为最近一次 run（终态）。
 * 3. 编辑：工具栏「编辑流程」/「复制定制」/「新建空白流程」后，按需加载可视化编辑器（WorkflowEditor 独立 chunk）。
 *
 * 模板工具栏只在模板列表就绪后出现（后端未提供 workflow_* 时画布与旧版完全一致）。静止优先：只有实时跟随且存在
 * 在跑步骤的连线带 `.active-flow`。不 import ../board/**；颜色只来自 CSS 变量（FA-01 / FA-02）。数据只经 state 层
 * 访问后端，不引用开发态 mock（G0）。
 */

import '../../styles/canvas.css';
import { Suspense, lazy, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Server } from 'lucide-react';
import { Icon } from '../Icon';
import { BUILTIN_WORKFLOW_ID, type OrchestrationRunView, type Role, type WorkflowTemplateSpec } from '../../ipc/types';
import { useAliasesStore } from '../../state/aliases';
import {
  configuredRemoteAgents,
  remotePillAgent,
  summarizeCliPills,
  useCliStatusStore,
} from '../../state/cliStatus';
import { useCustomDriversStore } from '../../state/customDrivers';
import { registerDrawerPanel } from '../../state/drawerRegistry';
import { useOrchestrationStore } from '../../state/orchestration';
import { useWorkspaceStore } from '../../state/projects';
import { useReviewStore } from '../../state/review';
import { useShell } from '../../state/shell';
import { toast } from '../../state/toast';
import { useUiStore, type SeatSectionRequest } from '../../state/ui';
import { selectActiveWorkflow, useWorkflowsStore } from '../../state/workflows';
import { Illustration } from '../common/Illustration';
import { useOrchComposerStore } from '../composer/orchComposerStore';
import {
  NODE_SPECS,
  RUN_STATE_LABEL,
  RUN_STATE_TONE,
  badgeClass,
  buildReplayFrames,
  hasAnyPin,
  pickCanvasRuns,
  reviewSummary,
  sameEffectiveReview,
} from './canvasModel';
import { NODE_DRAWER_PANEL, REPLAY_FRAME_MS, openNodeDrawer, useCanvasStore } from './canvasStore';
import { CustomDagView } from './CustomDagView';
import { DagBoard } from './DagBoard';
import { FloatDock } from './FloatDock';
import { NodeConfigDrawer, seatRoleOf, targetsEditableTemplate } from './NodeConfigDrawer';
import { WorkflowToolbar } from './WorkflowToolbar';

// chunk 加载即注册节点配置抽屉面板（壳层 DrawerSlot 按注册表渲染，不静态 import 画布代码）
registerDrawerPanel(NODE_DRAWER_PANEL, NodeConfigDrawer);

/** 可视化编排编辑器：只在进入编辑态时按需加载（独立 chunk，不计入画布 chunk 预算）。 */
const WorkflowEditor = lazy(() => import('./WorkflowEditor').then((mod) => ({ default: mod.WorkflowEditor })));

export interface TopologyCanvasProps {
  /** 「返回对话工作台」；缺省切回 chat 视图。 */
  onBackToChat?: () => void;
  /** 「打开设备与模型」；缺省打开 NodesModal。 */
  onOpenNodes?: () => void;
}

/** 蓝图模式的说明文案（自然语言，不含内部代号）。 */
export const BLUEPRINT_DESC =
  '这是编排协作的流程蓝图：中控接收需求后，规划与审查席位各自提出方案并互审，执行席位在沙箱中实现，最后由中控统一汇报。' +
  '卡片上显示每个角色当前绑定的模型，点击角色卡片可以锁定它使用的模型。';

/** 蓝图底部的快速开始提示。 */
export const BLUEPRINT_QUICKSTART =
  '快速开始：回到对话工作台，选择「编排协作」发送需求，这里会实时显示每个角色的进度；运行结束后还可以回放整个过程。';

/** 自定义流程蓝图的说明文案。 */
export function customBlueprintDesc(template: WorkflowTemplateSpec): string {
  return (
    `自定义流程「${template.name}」：共 ${template.nodes.length} 个节点、${template.edges.length} 条连线、` +
    `${template.gates.length} 个审阅门禁。发送「编排协作」时将按此流程运行；节点卡片上显示绑定的执行器（未绑定时自动匹配）。`
  );
}

/** 所展示 run 的自定义模板（内置模板 / 未携带时返回 null）。 */
export function customRunTemplate(
  run: Pick<OrchestrationRunView, 'workflowId' | 'workflowTemplate'>,
  workflows: readonly WorkflowTemplateSpec[],
): WorkflowTemplateSpec | null {
  const template = run.workflowTemplate;
  if (template) return template.builtin || template.id === BUILTIN_WORKFLOW_ID ? null : template;
  if (!run.workflowId || run.workflowId === BUILTIN_WORKFLOW_ID) return null;
  return workflows.find((item) => item.id === run.workflowId && !item.builtin) ?? null;
}

function CanvasActions({ back, openNodes }: { back: () => void; openNodes: () => void }) {
  return (
    <div className="topo-actions">
      <button type="button" className="btn-subtle btn-sm" onClick={back}>
        <Icon icon={ArrowLeft} size="xs" />
        返回对话工作台
      </button>
      <button type="button" className="btn-subtle btn-sm" aria-haspopup="dialog" onClick={openNodes}>
        <Icon icon={Server} size="xs" />
        打开设备与模型
      </button>
    </div>
  );
}

function triageText(run: OrchestrationRunView): string | null {
  if (!run.triage) return null;
  return `${run.triage.level}（${(Math.round(run.triage.scoreX10) / 10).toFixed(1)}/10）`;
}

export function TopologyCanvas({ onBackToChat, onOpenNodes }: TopologyCanvasProps) {
  const cli = useCliStatusStore((state) => state.cli);
  const nodes = useCliStatusStore((state) => state.nodes);
  const cliError = useCliStatusStore((state) => state.cliError);
  const nodesError = useCliStatusStore((state) => state.nodesError);
  const aliasesStatus = useAliasesStore((state) => state.status);
  const snapshot = useAliasesStore((state) => state.snapshot);
  const aliasesError = useAliasesStore((state) => state.error);
  const routeMode = useOrchComposerStore((state) => state.routeMode);
  const routePins = useOrchComposerStore((state) => state.routePins);
  const review = useReviewStore((state) => state.review);
  const sessionId = useWorkspaceStore((state) => state.activeSessionId);
  const runs = useOrchestrationStore((state) => state.runs);
  const replayState = useCanvasStore((state) => state.replay);
  const selectedRole = useCanvasStore((state) => state.selectedRole);
  const drawer = useUiStore((state) => state.drawer);
  const setView = useUiStore((state) => state.setView);
  const openModal = useUiStore((state) => state.openModal);
  const workflows = useWorkflowsStore((state) => state.workflows);
  const workflowsStatus = useWorkflowsStore((state) => state.status);
  const activeWorkflow = useWorkflowsStore(selectActiveWorkflow);
  const customDrivers = useCustomDriversStore((state) => state.drivers);
  const [editingId, setEditingId] = useState<string | null>(null);
  const seatRequest = useUiStore((state) => state.seatSectionRequest);
  const handledSeatRequest = useRef<SeatSectionRequest | null>(null);
  const { boot } = useShell();
  const bootReady = boot.phase === 'ready';
  const settings = boot.phase === 'ready' ? boot.settings : null;
  const titleId = useId();

  // 别名快照（参数舱默认值 / 节点抽屉）、路由设置（routeMode / routePins）与编排模板列表：boot 就绪后读取 / 对齐，均幂等
  useEffect(() => {
    if (!bootReady) return;
    void useAliasesStore.getState().load();
    void useWorkflowsStore.getState().load();
  }, [bootReady]);
  useEffect(() => {
    useOrchComposerStore.getState().hydrateRoute(settings);
  }, [settings]);

  // M1-F05（m3）：远端节点尚未上报工具时，官方协作流程画板上的远端算力池模块仍按画板自身定义与别名配置保留状态胶囊
  // （不再依赖 cliStatus 中写死的默认厂商名）
  const remoteFallback = useMemo(() => {
    const agents = configuredRemoteAgents(snapshot);
    for (const spec of Object.values(NODE_SPECS)) {
      const agent = spec.pill ? remotePillAgent(spec.pill) : null;
      if (agent && !agents.includes(agent)) agents.push(agent);
    }
    return agents;
  }, [snapshot]);
  const pills = useMemo(
    () => summarizeCliPills(cli, nodes, { cli: cliError, nodes: nodesError }, remoteFallback),
    [cli, nodes, cliError, nodesError, remoteFallback],
  );
  const driverNames = useMemo(
    () => new Map(customDrivers.map((driver): [string, string] => [driver.spec.id, driver.spec.displayName])),
    [customDrivers],
  );
  const { current, latest } = useMemo(() => pickCanvasRuns(runs, sessionId), [runs, sessionId]);
  const run = current ?? latest;
  const frames = useMemo(() => (run ? buildReplayFrames(run) : []), [run]);
  const replay = replayState !== null && run !== null && replayState.runId === run.id ? replayState : null;
  const frameIndex = replay ? Math.min(replay.frame, Math.max(0, frames.length - 1)) : 0;
  const frame = replay && frames.length > 0 ? frames[frameIndex] : null;

  // 回放：JS 定时器逐帧推进（到末帧自动停在最后一帧）；所展示的 run 变化时退出回放
  useEffect(() => {
    if (replayState !== null && (run === null || replayState.runId !== run.id)) {
      useCanvasStore.getState().stopReplay();
    }
  }, [replayState, run]);
  useEffect(() => {
    if (!replay || !replay.playing) return undefined;
    const last = frames.length - 1;
    if (replay.frame >= last) {
      useCanvasStore.getState().setReplayPlaying(false);
      return undefined;
    }
    const timer = setTimeout(() => {
      const next = replay.frame + 1;
      useCanvasStore.getState().setReplayFrame(next, next < last);
    }, REPLAY_FRAME_MS);
    return () => clearTimeout(timer);
  }, [replay, frames.length]);

  const back = onBackToChat ?? (() => setView('chat'));
  const openNodes = onOpenNodes ?? (() => openModal('nodes'));
  const configure = (role: Role): void => openNodeDrawer(role);
  const drawerRole = drawer === NODE_DRAWER_PANEL ? selectedRole : null;
  const aliasesLoading = aliasesStatus === 'idle' || aliasesStatus === 'loading';
  const customActive = activeWorkflow !== null && !activeWorkflow.builtin ? activeWorkflow : null;
  const editingTemplate =
    editingId === null ? null : (workflows.find((item) => item.id === editingId && !item.builtin) ?? null);

  // M1-F05 · 顶栏模型独立性胶囊「更换审查席位」：处理一次性席位定位请求（同一请求只处理一次，重复渲染不重复跳转）——
  // 可编辑的自定义模板 → 展开流程编辑器（请求留给编辑器挂载后消费：选中节点并定位到席位小节）；内置模板或无可编辑
  // 目标 → 经 NODE_SPECS 映射为角色后以既有 configure 打开节点配置抽屉（请求留给抽屉定位后消费）；映射不到角色（无席位
  // 节点）时不打开抽屉、直接消费请求。DAG 渲染、回放与工具栏逻辑不变。
  useEffect(() => {
    if (seatRequest === null || handledSeatRequest.current === seatRequest) return;
    const custom = seatRequest.templateId !== undefined && seatRequest.templateId !== BUILTIN_WORKFLOW_ID;
    // 自定义模板需要模板列表判定是否可编辑：列表读取中时等待
    if (custom && (workflowsStatus === 'idle' || workflowsStatus === 'loading')) return;
    handledSeatRequest.current = seatRequest;
    if (targetsEditableTemplate(seatRequest, workflows)) {
      if (editingId !== null && editingId !== seatRequest.templateId) {
        // 正在编辑其他流程：不替换编辑器（避免丢失未保存的修改）
        useUiStore.getState().consumeSeatSectionRequest();
        toast.warn('请先退出当前流程的编辑', { message: '正在编辑其他流程：保存或退出编辑后，再从顶栏重新打开席位设置。' });
        return;
      }
      setEditingId(seatRequest.templateId ?? null);
      return;
    }
    const role = seatRoleOf(seatRequest, run);
    if (role === null) {
      useUiStore.getState().consumeSeatSectionRequest();
      return;
    }
    // 与既有 configure(role) 同一路径（openNodeDrawer：写 selectedRole 并打开节点配置抽屉）
    openNodeDrawer(role);
  }, [seatRequest, workflows, workflowsStatus, run, editingId]);
  const toolbar = (
    <WorkflowToolbar editingId={editingTemplate?.id ?? null} onEdit={setEditingId} onExitEdit={() => setEditingId(null)} />
  );

  if (editingTemplate !== null) {
    return (
      <div className="stage stage-canvas" data-canvas-mode="edit">
        <div className="canvas-stage is-dag">
          <section className="canvas-wrap" aria-labelledby={titleId} data-canvas="edit">
            <header className="canvas-header">
              <div className="canvas-header-text">
                <h2 id={titleId}>
                  编排画布
                  <span className="sr-only"> · </span>
                  <span className="pill-badge sig">编辑</span>
                </h2>
                <p>拖动节点调整位置，连接上下游并设置审阅门禁；保存后，下次「编排协作」将按这个流程运行。</p>
              </div>
              <CanvasActions back={back} openNodes={openNodes} />
            </header>
            {toolbar}
            <Suspense fallback={<p className="canvas-note">正在加载流程编辑器…</p>}>
              <WorkflowEditor key={editingTemplate.id} template={editingTemplate} onClose={() => setEditingId(null)} />
            </Suspense>
          </section>
        </div>
      </div>
    );
  }

  if (run === null) {
    const pinned = hasAnyPin(routePins);
    const aliasNote =
      snapshot !== null
        ? null
        : aliasesError
          ? `模型映射读取失败（${aliasesError.code}）：卡片暂时无法显示默认模型。`
          : '正在读取模型映射…';
    return (
      <div className="stage stage-canvas" data-canvas-mode="blueprint">
        <div className="canvas-stage is-dag">
          <section className="canvas-wrap" aria-labelledby={titleId} data-canvas="blueprint">
            <header className="canvas-header">
              <div className="canvas-header-text">
                <h2 id={titleId}>
                  编排画布
                  <span className="sr-only"> · </span>
                  <span className="pill-badge">蓝图</span>
                </h2>
                <p>
                  <span className="canvas-triage" data-route-mode={routeMode}>
                    {routeMode === 'auto' ? '自动选择模型' : '手动锁定模型'}
                    {pinned ? ' · 含手动锁定' : ''}
                  </span>{' '}
                  {customActive ? customBlueprintDesc(customActive) : BLUEPRINT_DESC}
                </p>
                {aliasNote && !customActive && <p className="canvas-note">{aliasNote}</p>}
              </div>
            </header>

            {toolbar}

            {customActive ? (
              <CustomDagView mode="blueprint" template={customActive} driverNames={driverNames} />
            ) : (
              <DagBoard
                mode="blueprint"
                run={null}
                snapshot={snapshot}
                selectedRole={drawerRole}
                onConfigure={configure}
                aliasesLoading={aliasesLoading}
                routeMode={routeMode}
                routePins={routePins}
                pills={pills}
              />
            )}

            <footer className="canvas-blueprint-foot" role="group" aria-label="快速开始">
              {/* IMG-01 · M2-FE-06：canvas-idle 插画（静默的蓝图节点网格；不含文字） */}
              <div className="canvas-idle-scene" data-scene="canvas-idle" aria-hidden="true">
                <Illustration scene="canvas-idle" className="canvas-idle-illus" />
              </div>
              <p className="canvas-quickstart">{BLUEPRINT_QUICKSTART}</p>
              <CanvasActions back={back} openNodes={openNodes} />
            </footer>
          </section>
        </div>
      </div>
    );
  }

  const live = replay === null;
  const steps = frame ? frame.steps : run.steps;
  const triage = triageText(run);
  const phaseText = replay ? `回放 · ${frameIndex + 1}/${frames.length}` : RUN_STATE_LABEL[run.state];
  const phaseTone = replay ? 'sig' : RUN_STATE_TONE[run.state];
  const runTemplate = customRunTemplate(run, workflows);
  const snapshotDiffers = runTemplate === null && !sameEffectiveReview(run.review, review);
  const modeDesc =
    run.mode === 'auto'
      ? '自动选择模型：本次运行由中控按任务难度为每个角色挑选模型，被锁定的角色使用锁定值。'
      : '手动模式：未锁定的角色使用默认模型，被锁定的角色使用锁定值。';

  return (
    <div className="stage stage-canvas" data-canvas-mode="dag">
      <div className="canvas-stage is-dag">
        <section className="canvas-wrap" aria-labelledby={titleId} data-canvas="dag" data-run-id={run.id}>
          <header className="canvas-header">
            <div className="canvas-header-text">
              <h2 id={titleId}>
                编排画布
                <span className="sr-only"> · </span>
                <span className={badgeClass(phaseTone)} data-run-state={run.state}>
                  {phaseText}
                </span>
                {triage && <span className="canvas-triage">{triage}</span>}
              </h2>
              <p>
                {runTemplate ? `本次按自定义流程「${runTemplate.name}」运行，节点按实际步骤点亮。` : modeDesc}
                {current === null ? ' 当前没有进行中的编排，显示的是最近一次编排的最终状态。' : ''}
                {runTemplate ? '' : '点击角色卡片可在右侧抽屉锁定参数。'}
              </p>
              {snapshotDiffers && (
                <p className="canvas-note" data-testid="review-snapshot-note">
                  本次运行按启动时的审查设置执行（{reviewSummary(run.review)}）；当前设置（{reviewSummary(review)}）会在下次编排协作时生效。
                </p>
              )}
              {run.errorCode && (
                <p className="canvas-note is-err">
                  运行错误：{run.errorCode}
                  {run.errorMessage ? ` · ${run.errorMessage}` : ''}
                </p>
              )}
            </div>
            <CanvasActions back={back} openNodes={openNodes} />
          </header>

          {toolbar}

          {runTemplate ? (
            <CustomDagView mode={live ? 'live' : 'replay'} template={runTemplate} steps={steps} driverNames={driverNames} />
          ) : (
            <DagBoard
              mode={live ? 'live' : 'replay'}
              run={run}
              steps={steps}
              snapshot={snapshot}
              selectedRole={drawerRole}
              onConfigure={configure}
            />
          )}
        </section>
      </div>
      <FloatDock run={run} frames={frames} replay={replay} />
    </div>
  );
}
