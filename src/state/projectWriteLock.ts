import { create } from 'zustand';
import { ipc } from '../ipc/client';
import type { AppError } from '../ipc/errors';

export const useProjectWriteLockStore = create<{ owners: Record<string, string | null> }>()(() => ({
  owners: {},
}));

const requests = new Map<string, Promise<unknown>>();

function setOwner(projectId: string, activeRunId: string | null) {
  useProjectWriteLockStore.setState((state) =>
    state.owners[projectId] === activeRunId
      ? state
      : { owners: { ...state.owners, [projectId]: activeRunId } },
  );
}

export function refreshProjectWriteLock(projectId: string): Promise<void> {
  const request = Promise.resolve()
    .then(() => ipc.projectWriteLockStatus({ projectId }))
    .then(
      (status) => {
        if (requests.get(projectId) === request && status?.projectId === projectId) {
          setOwner(projectId, status.activeRunId);
        }
      },
      () => undefined, // Keep the last status if a read fails; writes still enforce the lock in the backend.
    )
    .finally(() => {
      if (requests.get(projectId) === request) requests.delete(projectId);
    });
  requests.set(projectId, request);
  return request;
}

export function refreshAfterWriteLockConflict(
  error: AppError,
  fallbackProjectId?: string | null,
): void {
  if (!error.is('PROJECT_WRITE_LOCKED')) return;
  const detail = error.detail as { projectId?: unknown; activeRunId?: unknown } | null | undefined;
  const projectId = typeof detail?.projectId === 'string' ? detail.projectId : fallbackProjectId;
  if (!projectId) return;
  if (typeof detail?.activeRunId === 'string') setOwner(projectId, detail.activeRunId);
  void refreshProjectWriteLock(projectId);
}
