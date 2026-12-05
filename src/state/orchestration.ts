import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { toAppError } from '../ipc/errors';
import { isOrchestrationRunView } from '../ipc/events';
import {
  isTerminalOrchestrationState,
  type OrchCancelReq,
  type OrchDecideReq,
  type OrchInterruptReq,
  type OrchestrationRunView,
  type OrchStartReq,
  type OrchStartRes,
  type OrchTriagePreviewReq,
  type TriagePreview,
} from '../ipc/types';
import { useWorkspaceStore } from './projects';
import { refreshAfterWriteLockConflict, refreshProjectWriteLock } from './projectWriteLock';
import { useReviewStore } from './review';
import { useWriteIsolationStore } from './writeIsolation';

interface OrchestrationStore {
  runs: Record<string, OrchestrationRunView>;
  byTurn: Record<string, string>;
  applyRunEvent(run: OrchestrationRunView): boolean;
  activeRunForSession(sessionId: string | null): OrchestrationRunView | null;
  loadRun(runId: string): Promise<OrchestrationRunView>;
  start(req: OrchStartReq): Promise<OrchStartRes>;
  decide(req: OrchDecideReq): Promise<OrchestrationRunView>;
  cancel(req: OrchCancelReq): Promise<void>;
  interrupt(req: OrchInterruptReq): Promise<void>;
  preview(req: OrchTriagePreviewReq): Promise<TriagePreview>;
}

const pending = new Map<string, Promise<OrchestrationRunView>>();

export const useOrchestrationStore = create<OrchestrationStore>()((set, get) => ({
  runs: {},
  byTurn: {},

  applyRunEvent: (run) => {
    if (!isOrchestrationRunView(run)) return false;
    const { runs, byTurn } = get();
    const current = Object.hasOwn(runs, run.id) ? runs[run.id] : undefined;
    if (current && run.rev <= current.rev) return false;
    set({
      runs: { ...runs, [run.id]: run },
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

  start: async (req) => {
    const projectId = useWorkspaceStore.getState().activeProjectId;
    const result = await ipc.orchStart({
      ...req,
      review: req.review ?? useReviewStore.getState().review,
      writeIsolation: req.writeIsolation ?? useWriteIsolationStore.getState().writeIsolation,
    }).catch((error: unknown) => {
      const appError = toAppError(error);
      refreshAfterWriteLockConflict(appError, projectId);
      throw appError;
    });
    // The command committed even if the fallback read fails; orch:run can still reconcile it.
    if (!get().runs[result.runId]) await get().loadRun(result.runId).catch(() => undefined);
    return result;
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

export function resetOrchestrationStore(): void {
  pending.clear();
  useOrchestrationStore.setState({ runs: {}, byTurn: {} });
}
