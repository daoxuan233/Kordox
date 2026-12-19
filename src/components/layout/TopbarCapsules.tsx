/**
 * M1-F05 · 顶栏 'topbar.capsule' 插槽宿主（由 TopBar 以 React.lazy 挂载，不计入入口包）。
 *
 * - boot 就绪后经 loadKernelModules 读取一次已启用模块（exe_caps_list.enabledModules），构造胶囊 ctx：
 *   当前会话展示的运行（activeRunId）、该运行的模型独立性评估（smdp）与「定位到席位小节」回调（openSeatSection）。
 * - 功能模块按 ctx 判定是否出现（无运行 / 未产出评估 / 模块缺席时不出现）；胶囊永不阻断任何操作：单个扩展渲染失败时
 *   静默隐藏，不在顶栏显示崩溃卡。
 * - openSeatSection 只经 useUiStore.openSeatSection 写入一次性请求并切到画布；扩展组件不得自行操作路由或改 store。
 */

import { Suspense, useCallback, useEffect, useMemo } from 'react';
import {
  BUILTIN_WORKFLOW_ID,
  isTerminalOrchestrationState,
  type OrchestrationRunView,
  type StepKind,
} from '../../ipc/types';
import { useSlot } from '../../kernel/extensions';
import type { TopbarCapsuleContext } from '../../kernel/slotContexts';
import { loadKernelModules, useEnabledModules } from '../../state/kernelModules';
import { useOrchestrationStore } from '../../state/orchestration';
import { useWorkspaceStore } from '../../state/projects';
import { useBootReady } from '../../state/shell';
import { useUiStore, type SeatSectionRequest } from '../../state/ui';
import { ErrorBoundary } from '../common/ErrorBoundary';

const REVIEW_STEP_KINDS: ReadonlySet<StepKind> = new Set<StepKind>(['r1_review', 'r2_review', 'r3_review']);

/** 顶栏展示的编排运行：当前会话中最近的进行中运行；没有进行中的运行时取最近一次运行。 */
export function pickTopbarRun(
  runs: Readonly<Record<string, OrchestrationRunView>>,
  sessionId: string | null,
): OrchestrationRunView | null {
  let current: OrchestrationRunView | null = null;
  let latest: OrchestrationRunView | null = null;
  if (sessionId === null) return null;
  for (const run of Object.values(runs)) {
    if (run.sessionId !== sessionId) continue;
    if (latest === null || run.createdAt > latest.createdAt) latest = run;
    if (!isTerminalOrchestrationState(run.state) && (current === null || run.createdAt > current.createdAt)) current = run;
  }
  return current ?? latest;
}

/**
 * 「更换审查席位」的定位目标：所运行的模板 + 最近一次评审步骤对应的节点（自定义流程取 workflowNodeId，官方流程取
 * 角色节点）；尚无评审步骤时自定义流程取第一个交叉审阅节点。传入任务卡时由画布按该卡的评审步骤解析节点。
 */
export function seatTargetOfRun(run: OrchestrationRunView, cardKey?: string): SeatSectionRequest {
  const template = run.workflowTemplate;
  const templateId = template?.id ?? run.workflowId ?? BUILTIN_WORKFLOW_ID;
  if (cardKey) return { templateId, cardKey };
  const step = [...run.steps].reverse().find((item) => REVIEW_STEP_KINDS.has(item.kind));
  const nodeId = step
    ? (step.workflowNodeId ?? step.role)
    : template && !template.builtin
      ? template.nodes.find((node) => node.kind === 'review')?.id
      : undefined;
  return nodeId ? { templateId, nodeId } : { templateId };
}

/** 该运行最新的模型独立性评估：优先取随运行事件下发的独立性事件（同一运行），否则取运行快照。 */
export function smdpOfRun(run: OrchestrationRunView | null): TopbarCapsuleContext['smdp'] {
  if (run === null) return null;
  return run.smdpEvent && run.smdpEvent.runId === run.id ? run.smdpEvent.smdp : run.smdp;
}

export default function TopbarCapsules() {
  const ready = useBootReady();
  useEffect(() => {
    if (ready) void loadKernelModules();
  }, [ready]);
  const enabledModules = useEnabledModules();
  const projectId = useWorkspaceStore((state) => state.activeProjectId) ?? '';
  const sessionId = useWorkspaceStore((state) => state.activeSessionId);
  const runs = useOrchestrationStore((state) => state.runs);
  const run = useMemo(() => pickTopbarRun(runs, sessionId), [runs, sessionId]);
  const smdp = smdpOfRun(run);
  const openSeatSection = useCallback(
    (cardKey?: string): void => {
      if (run) useUiStore.getState().openSeatSection(seatTargetOfRun(run, cardKey));
    },
    [run],
  );
  const ctx = useMemo<TopbarCapsuleContext>(
    () => ({ projectId, enabledModules, activeRunId: run?.id ?? null, smdp, openSeatSection }),
    [projectId, enabledModules, run, smdp, openSeatSection],
  );
  const extensions = useSlot('topbar.capsule', ctx);
  if (extensions.length === 0) return null;
  return (
    <div className="tb-capsules" data-slot="topbar.capsule">
      {extensions.map(({ id, Component }) => (
        <ErrorBoundary key={id} name="顶栏胶囊" fallback={() => null}>
          <Suspense fallback={null}>
            <Component ctx={ctx} />
          </Suspense>
        </ErrorBoundary>
      ))}
    </div>
  );
}
