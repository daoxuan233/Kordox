import { useState } from 'react';
import { RotateCw, Trash2 } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type { ProjectWorktreeView } from '../../ipc/types';
import { Icon } from '../Icon';
import { ORCH_STATE_LABEL } from '../chat/orchMeta';
import { BridgeConfirmation } from '../common/BridgeConfirmation';
import { ErrorCard } from '../common/ErrorCard';
import { isFinishedWorktree, useProjectWorktrees } from './useProjectWorktrees';

export function ProjectWorktreeList({ projectId }: { projectId: string }) {
  const { trees, loading, error, refresh } = useProjectWorktrees(projectId);
  const [armed, setArmed] = useState<ProjectWorktreeView | null>(null);
  const [discarded, setDiscarded] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [discardError, setDiscardError] = useState<AppError | null>(null);

  async function discard() {
    if (!armed || busy) return;
    setBusy(true);
    setDiscardError(null);
    try {
      await ipc.projectWorktreeDiscard({ worktreeId: armed.id, confirmed: true });
      setDiscarded(armed.branch);
      setArmed(null);
      refresh();
    } catch (failure) {
      setDiscardError(toAppError(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="audit-section" aria-label="项目工作树">
      <header className="audit-section-head">
        <h4>项目工作树</h4>
        <button
          type="button"
          className="icon-btn sm"
          title="刷新工作树"
          aria-label="刷新工作树"
          disabled={loading || armed !== null}
          onClick={refresh}
        >
          <Icon icon={RotateCw} size="xs" />
        </button>
      </header>
      {loading && (
        <p className="audit-muted" role="status">
          正在读取工作树…
        </p>
      )}
      {error && (
        <ErrorCard compact error={error} where="项目工作树" onRetry={refresh} retryMode="always" />
      )}
      {!loading && !error && trees.length === 0 && (
        <p className="audit-muted">当前项目没有隔离工作树。</p>
      )}
      {trees.length > 0 && (
        <ul className="audit-rows" aria-label="工作树列表" aria-busy={loading}>
          {trees.map((tree) => (
            <li key={tree.id}>
              <div className="audit-row-head">
                <strong>{tree.branch}</strong>
                <span className="pill-badge">
                  {tree.discardedAt !== null
                    ? '已丢弃'
                    : isFinishedWorktree(tree)
                      ? '已保留'
                      : '使用中'}
                </span>
              </div>
              <p className="audit-muted">
                {ORCH_STATE_LABEL[tree.runState]} · 基准{' '}
                <code title={tree.baseSha}>{tree.baseSha.slice(0, 8)}</code>
              </p>
              <code className="m4-path">{tree.path}</code>
              {isFinishedWorktree(tree) && (
                <div className="remedy-row">
                  <button
                    type="button"
                    className="btn-subtle btn-sm"
                    disabled={
                      loading || busy || !!error || (armed !== null && armed.id !== tree.id)
                    }
                    aria-label={`丢弃工作树 ${tree.branch}`}
                    aria-expanded={armed?.id === tree.id}
                    onClick={() => {
                      setDiscardError(null);
                      setArmed(tree);
                    }}
                  >
                    <Icon icon={Trash2} size="xs" />
                    丢弃工作树…
                  </button>
                </div>
              )}
              {armed?.id === tree.id && (
                <BridgeConfirmation
                  action="丢弃工作树"
                  target={tree.branch}
                  impact="将移除该隔离工作树及其中未提交的文件，不影响项目主目录。"
                  busy={busy}
                  confirmDisabled={loading || error !== null || !isFinishedWorktree(tree)}
                  onCancel={() => setArmed(null)}
                  onConfirm={discard}
                >
                  {discardError && <ErrorCard compact error={discardError} where="丢弃工作树" />}
                </BridgeConfirmation>
              )}
            </li>
          ))}
        </ul>
      )}
      {discarded && (
        <p className="remedy-note" role="status">
          已丢弃工作树：{discarded}
        </p>
      )}
    </section>
  );
}
