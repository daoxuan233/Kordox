import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import { LIMITS, type BoardSnapshotReq, type BoardViewMode, type WorkBoardSnapshot } from '../ipc/types';
import { useUiStore } from './ui';
import { readSearchParam, replaceSearchParams } from './url';

export const BOARD_REFRESH_INTERVAL_MS = 1000;

type BoardScope = Partial<Omit<BoardSnapshotReq, 'onlyWaiting'>>;
interface BoardStore {
  snapshot: WorkBoardSnapshot | null;
  loading: boolean;
  error: AppError | null;
  dirty: boolean;
  onlyWaiting: boolean;
  viewMode: BoardViewMode;
  setOnlyWaiting(value: boolean): void;
  setViewMode(mode: BoardViewMode): void;
  markDirty(): void;
  refreshSnapshot(scope?: BoardScope): Promise<void>;
}

export function readBoardUrl(search?: string): Pick<BoardStore, 'viewMode' | 'onlyWaiting'> {
  const stage = readSearchParam('stage', search)?.trim().toLowerCase();
  const mode = readSearchParam('boardView', search)?.trim().toLowerCase();
  const waiting = readSearchParam('onlyWaiting', search)?.trim().toLowerCase();
  return {
    viewMode: mode === 'timeline' || mode === 'table' ? mode : stage === 'board-table' ? 'table' : 'timeline',
    onlyWaiting: waiting === '1' || waiting === 'true'
      || (waiting !== '0' && waiting !== 'false' && stage === 'board-only-wait'),
  };
}

let scope: BoardScope = {};
let lastFetch = -Infinity;
let request: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

function clearTimer(): void {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
}

export const useBoardStore = create<BoardStore>()((set, get) => {
  const fetchSnapshot = (): Promise<void> => {
    clearTimer();
    lastFetch = Date.now();
    const req: BoardSnapshotReq = { ...scope, limit: scope.limit ?? LIMITS.boardSnapshotGroupsMax, onlyWaiting: get().onlyWaiting };
    const current = ipc.boardSnapshot(req).then(
      (snapshot) => { if (request === current) set({ snapshot, loading: false }); },
      (error: unknown) => { if (request === current) set({ error: toAppError(error), loading: false }); },
    ).finally(() => {
      if (request !== current) return;
      request = null;
      if (get().dirty) schedule();
    });
    request = current;
    set({ loading: true, error: null, dirty: false });
    return current;
  };

  const schedule = (): Promise<void> => {
    if (request) return request;
    const delay = lastFetch + BOARD_REFRESH_INTERVAL_MS - Date.now();
    if (delay <= 0) return fetchSnapshot();
    timer ??= setTimeout(() => {
      timer = undefined;
      if (!request && get().dirty) void fetchSnapshot();
    }, delay);
    return Promise.resolve();
  };

  return {
    ...readBoardUrl(),
    snapshot: null,
    loading: false,
    error: null,
    dirty: true,
    setViewMode: (viewMode) => {
      set({ viewMode });
      replaceSearchParams({ boardView: viewMode });
    },
    setOnlyWaiting: (onlyWaiting) => {
      const changed = get().onlyWaiting !== onlyWaiting;
      replaceSearchParams({ onlyWaiting: onlyWaiting ? '1' : '0' });
      if (!changed) return;
      set({ onlyWaiting, dirty: true });
      if (lastFetch !== -Infinity || useUiStore.getState().view === 'board') void fetchSnapshot();
    },
    markDirty: () => {
      if (!get().dirty) set({ dirty: true });
      if (lastFetch !== -Infinity || useUiStore.getState().view === 'board') void schedule();
    },
    refreshSnapshot: (next) => {
      if (next && (next.projectId !== scope.projectId || next.sessionId !== scope.sessionId ||
        next.since !== scope.since || next.limit !== scope.limit)) {
        scope = { ...next };
        set({ snapshot: null });
        return fetchSnapshot();
      }
      if (!request) set({ dirty: true });
      return schedule();
    },
  };
});

export function resetBoardStore(search?: string): void {
  clearTimer();
  scope = {};
  lastFetch = -Infinity;
  request = null;
  useBoardStore.setState({ ...readBoardUrl(search), snapshot: null, loading: false, error: null, dirty: true });
}
