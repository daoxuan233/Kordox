import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import { isOrchestrationRunView } from '../ipc/events';
import {
  isTerminalOrchestrationState,
  type ExecutionMode,
  type OrchCancelReq,
  type OrchDecideReq,
  type OrchInterruptReq,
  type OrchestrationRunView,
  type OrchStartReq,
  type OrchStartRes,
  type OrchTriagePreviewReq,
  type TriagePreview,
  type WriteIsolationMode,
} from '../ipc/types';
import { placementOwner, sendWithPlacement, type PlacementConfirmState, type PlacementScope } from './preflight';
import { useWorkspaceStore } from './projects';
import { refreshAfterWriteLockConflict, refreshProjectWriteLock } from './projectWriteLock';
import { useReviewStore } from './review';
import { useWorkflowsStore } from './workflows';
import { useWriteIsolationStore } from './writeIsolation';

/** 放置确认的挂载位：发起会话 + 确认引擎状态（M1-F04-A）。 */
export interface PlacementSlot {
  sessionId: string;
  state: PlacementConfirmState;
}

/** 用户确认后（携票重发 / 重新提交）的结果回调；首发结果仍由 start 的返回值 / 抛错给出。 */
export interface StartHooks {
  onSent?(res: OrchStartRes, converged: boolean): void;
  onFailed?(error: AppError): void;
}

interface OrchestrationStore {
  runs: Record<string, OrchestrationRunView>;
  byTurn: Record<string, string>;
  /** orch_start 收到放置规则确认挑战时的待确认状态（Composer 用 PlacementConfirmPanel 展示）。 */
  placement: PlacementSlot | null;
  applyRunEvent(run: OrchestrationRunView): boolean;
  activeRunForSession(sessionId: string | null): OrchestrationRunView | null;
  loadRun(runId: string): Promise<OrchestrationRunView>;
  /** 成功返回启动结果；收到放置确认挑战时返回 null（待用户确认，结果经 hooks 回调）；其余失败抛 AppError。 */
  start(req: OrchStartReq, hooks?: StartHooks): Promise<OrchStartRes | null>;
  decide(req: OrchDecideReq): Promise<OrchestrationRunView>;
  cancel(req: OrchCancelReq): Promise<void>;
  interrupt(req: OrchInterruptReq): Promise<void>;
  preview(req: OrchTriagePreviewReq): Promise<TriagePreview>;
}

const pending = new Map<string, Promise<OrchestrationRunView>>();
/** 编辑器中改选「直接写入工作区」的自定义模板（本次打开应用期间有效）：启动时附 isolation.mode = direct，由服务端逐次签发确认。 */
export const directWriteWorkflows = new Set<string>();

/**
 * 本次编排是否以直接写入启动：编辑器中改选直写的自定义模板，且按其已保存的模板快照确实需要写入（与 dag_runtime.rs ·
 * execution_mode + has_writes 一致：模板与本次都不是仅规划，且至少一个节点允许修改代码）；否则绝不附 isolation.mode = direct。
 */
export const directWriteFor = (workflowId: string | undefined, execution: ExecutionMode): boolean => {
  const template = directWriteWorkflows.has(workflowId ?? '') ? useWorkflowsStore.getState().workflows.find((item) => item.id === workflowId) : null;
  return !!template && execution !== 'plan_only' && template.isolation.execution !== 'plan_only' &&
    template.nodes.some((node) => node.writePermission === 'sandbox_write');
};

/**
 * 实际生效的写隔离方式（与 orchestrator/mod.rs · preflight.rs 一致，预检与启动共用）：直接写入 → write_lock（服务端同样
 * 强制）；自定义模板 → 省略，由服务端取模板自带的隔离设置（不再用全局设置覆盖）；内置流程 → 全局写隔离设置。
 */
export const writeIsolationFor = (workflowId: string | undefined, execution: ExecutionMode): WriteIsolationMode | undefined =>
  directWriteFor(workflowId, execution) ? 'write_lock' : workflowId ? undefined : useWriteIsolationStore.getState().writeIsolation;
/** store.placement 槽位的所有权：新的编排启动取代旧流程，迟到的旧响应不覆盖、不清除新的确认状态。 */
const placementSlot = placementOwner();

export const useOrchestrationStore = create<OrchestrationStore>()((set, get) => ({
  runs: {},
  byTurn: {},
  placement: null,

  applyRunEvent: (run) => {
    if (!isOrchestrationRunView(run)) return false;
    const { runs, byTurn } = get();
    const current = Object.hasOwn(runs, run.id) ? runs[run.id] : undefined;
    if (current && run.rev <= current.rev) return false;
    // R4 · M08：验证覆写只递增 card.rev（run.rev 不变）——迟到的更高 run.rev 快照中 card.rev 更旧的卡片保留本地已同步的
    // verifyMode / rev，其余字段一律取新快照
    const cards = current?.taskCards;
    const next = cards ? { ...run, taskCards: run.taskCards?.map((card) => {
      const prev = cards.find((item) => item.id === card.id);
      return prev && prev.rev > card.rev ? { ...card, verifyMode: prev.verifyMode, rev: prev.rev } : card;
    }) } : run;
    set({
      runs: { ...runs, [run.id]: next },
      byTurn: byTurn[run.turnId] === run.id ? byTurn : { ...byTurn, [run.turnId]: run.id },
    });
    if (run.execution === 'sandbox' && run.writeIsolation === 'write_lock' &&
        (!current || isTerminalOrchestrationState(current.state) !== isTerminalOrchestrationState(run.state))) {
      if (useWorkspaceStore.getState().activeProjectId === run.projectId) void refreshProjectWriteLock(run.projectId);
    }
    return true;
  },

  activeRunForSession: (sessionId) => {
    if (sessionId === null) return null;
    let active: OrchestrationRunView | null = null;
    for (const run of Object.values(get().runs)) {
      if (run.sessionId !== sessionId || isTerminalOrchestrationState(run.state)) continue;
      if (active === null || run.createdAt > active.createdAt) active = run;
    }
    return active;
  },

  loadRun: (runId) => {
    const existing = pending.get(runId);
    if (existing) return existing;
    const request = ipc.orchGet({ runId }).then((run) => {
      if (pending.get(runId) !== request) return run;
      get().applyRunEvent(run);
      return get().runs[runId] ?? run;
    }).finally(() => {
      if (pending.get(runId) === request) pending.delete(runId);
    });
    pending.set(runId, request);
    return request;
  },

  start: async (req, hooks = {}) => {
    const projectId = useWorkspaceStore.getState().activeProjectId;
    // The command committed even if the fallback read fails; orch:run can still reconcile it.
    const reconcile = async (result: OrchStartRes): Promise<void> => {
      if (!get().runs[result.runId]) await get().loadRun(result.runId).catch(() => undefined);
    };
    const first = await sendWithPlacement(
      {
        ...req,
        review: req.review ?? useReviewStore.getState().review,
        writeIsolation: req.writeIsolation ?? writeIsolationFor(req.workflowId, req.execution),
        ...(!req.isolation && directWriteFor(req.workflowId, req.execution) ? { isolation: { mode: 'direct' as const } } : {}),
      },
      {
        send: (body) => ipc.orchStart(body),
        scope: readPlacementScope,
        watch: watchPlacementScope,
        owner: placementSlot,
        // 只有编排启动识别「本次成功启动的新运行」（携票重发在途期间产生的运行不误判失效）
        allowStartedRunOnSuccess: true,
        publish: (state) => set({ placement: state ? { sessionId: req.sessionId, state } : null }),
        onSent: (result, converged) => {
          void reconcile(result).then(() => hooks.onSent?.(result, converged));
        },
        onFailed: (error) => {
          refreshAfterWriteLockConflict(error, projectId);
          hooks.onFailed?.(error);
        },
      },
    );
    if (first.kind === 'failed') {
      refreshAfterWriteLockConflict(first.error, projectId);
      throw first.error;
    }
    if (first.kind !== 'sent') return null;
    await reconcile(first.value);
    return first.value;
  },

  decide: async (req) => {
    try {
      const run = await ipc.orchDecide(req);
      get().applyRunEvent(run);
      if (req.choice === 'stop' && run.execution === 'sandbox' && run.writeIsolation === 'write_lock') {
        void refreshProjectWriteLock(run.projectId);
      }
      return get().runs[run.id] ?? run;
    } catch (error) {
      const appError = toAppError(error);
      if (appError.is('DECISION_STALE', 'ORCH_INVALID_TRANSITION')) {
        await get().loadRun(req.runId).catch(() => undefined);
      }
      throw appError;
    }
  },

  cancel: async (req) => {
    await ipc.orchCancel(req);
    const run = get().runs[req.runId];
    if (!run || !isTerminalOrchestrationState(run.state)) await get().loadRun(req.runId).catch(() => undefined);
    if (run?.execution === 'sandbox' && run.writeIsolation === 'write_lock') void refreshProjectWriteLock(run.projectId);
  },

  interrupt: async (req) => {
    await ipc.orchInterrupt(req);
    await get().loadRun(req.runId).catch(() => undefined);
    const run = get().runs[req.runId];
    if (run && req.scope === 'whole_run') void refreshProjectWriteLock(run.projectId);
  },

  preview: (req) => ipc.orchTriagePreview(req),
}));

export function useActiveOrchestrationRun(): OrchestrationRunView | null {
  const sessionId = useWorkspaceStore((state) => state.activeSessionId);
  return useOrchestrationStore((state) => state.activeRunForSession(sessionId));
}

/** 放置确认的作用域：当前项目 / 会话 / 该会话的活跃运行（切换任一即失效）。 */
export function readPlacementScope(): PlacementScope {
  const { activeProjectId, activeSessionId } = useWorkspaceStore.getState();
  return {
    projectId: activeProjectId,
    sessionId: activeSessionId,
    runId: useOrchestrationStore.getState().activeRunForSession(activeSessionId)?.id ?? null,
  };
}

/** 可订阅变化的 store（zustand）。 */
export interface Subscribable {
  subscribe(listener: () => void): () => void;
}

/** 作用域可能变化时回调（工作区、编排运行，以及调用方附加的 store 变化）；返回取消订阅函数。 */
export function watchPlacementScope(onChange: () => void, ...extra: Subscribable[]): () => void {
  const stores: Subscribable[] = [useWorkspaceStore, useOrchestrationStore, ...extra];
  const offs = stores.map((store) => store.subscribe(onChange));
  return () => offs.forEach((off) => off());
}

export function resetOrchestrationStore(): void {
  pending.clear();
  directWriteWorkflows.clear();
  placementSlot.revoke();
  useOrchestrationStore.setState({ runs: {}, byTurn: {}, placement: null });
}
