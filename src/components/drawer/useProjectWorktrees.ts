import { useEffect, useState } from 'react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import { isTerminalOrchestrationState, type ProjectWorktreeView } from '../../ipc/types';
import { useOrchestrationStore } from '../../state/orchestration';

export function isFinishedWorktree(tree: ProjectWorktreeView): boolean {
  return tree.discardedAt === null && isTerminalOrchestrationState(tree.runState);
}

export function useProjectWorktrees(projectId: string) {
  const runs = useOrchestrationStore((state) =>
    Object.values(state.runs)
      .filter((run) => run.projectId === projectId && run.writeIsolation === 'git_worktree')
      .map((run) => `${run.id}:${run.state}`)
      .join(','),
  );
  const [trees, setTrees] = useState<ProjectWorktreeView[]>([]);
  const [error, setError] = useState<AppError | null>(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((previous) => previous + 1);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError(null);
    void ipc
      .projectWorktreeList({ projectId })
      .then(
        (items) => {
          if (current) setTrees(items);
        },
        (failure: unknown) => {
          if (current) setError(toAppError(failure));
        },
      )
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [projectId, revision, runs]);

  return { trees, error, loading, refresh };
}
